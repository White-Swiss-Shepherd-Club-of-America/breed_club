import { createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import app from "../index.js";
import { clubs, contacts, healthTestTypeOrgs, healthTestTypes, members, organizations } from "../db/schema.js";
import { autoCreateMissingOrgs } from "../lib/extraction/index.js";
import { getTestDb, TEST_DATABASE_URL, withClub, withRollback } from "../test/db.js";
import { hasDb } from "../test/setup.js";

/** Requests go through the real app, so fixtures are committed (see idor.int.test.ts). */

const { publicKey, privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

function token(clerkUserId: string): string {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = `${encode({ alg: "RS256", typ: "JWT", kid: "local" })}.${encode({
    sub: clerkUserId,
    iat: now - 5,
    nbf: now - 5,
    exp: now + 300,
  })}`;
  const signer = createSign("RSA-SHA256");
  signer.update(body);
  return `${body}.${signer.sign(privateKey).toString("base64url")}`;
}

describe.skipIf(!hasDb)("organizations and test types admin", () => {
  const db = getTestDb();
  const slug = `orgs-${randomUUID().slice(0, 8)}`;
  const adminUser = `user_${slug}`;
  let clubId: string;

  const send = (method: string, path: string, body?: object) =>
    app.fetch(
      new Request(`http://localhost/api/admin${path}`, {
        method,
        headers: { Authorization: `Bearer ${token(adminUser)}`, "content-type": "application/json" },
        body: body && JSON.stringify(body),
      }),
      {
        DATABASE_URL: TEST_DATABASE_URL,
        CLUB_SLUG: slug,
        CLERK_SECRET_KEY: "sk_test_offline",
        CLERK_JWT_KEY: publicKey,
      },
      { waitUntil: () => {}, passThroughOnException: () => {}, props: {} }
    );

  beforeAll(async () => {
    const [club] = await db.insert(clubs).values({ name: slug, slug, breed_name: "Test Breed" }).returning();
    clubId = club.id;
    const [contact] = await db.insert(contacts).values({ club_id: clubId, full_name: "Admin" }).returning();
    await db.insert(members).values({
      club_id: clubId,
      contact_id: contact.id,
      clerk_user_id: adminUser,
      tier: "admin",
      membership_status: "active",
      is_admin: true,
    });
    await db.insert(organizations).values([
      { club_id: clubId, name: "Registry One", type: "kennel_club" },
      { club_id: clubId, name: "Registry Two", type: "kennel_club" },
    ]);
  });

  afterAll(async () => {
    await db.delete(healthTestTypes).where(eq(healthTestTypes.club_id, clubId));
    await db.delete(organizations).where(eq(organizations.club_id, clubId));
    await db.delete(members).where(eq(members.club_id, clubId));
    await db.delete(contacts).where(eq(contacts.club_id, clubId));
    await db.delete(clubs).where(eq(clubs.id, clubId));
  });

  const names = async () =>
    (await db.select().from(organizations).where(eq(organizations.club_id, clubId))).map((o) => o.name).sort();

  it("answers 409 to creating a second one with the same name", async () => {
    const res = await send("POST", "/organizations", { name: "Registry One", type: "kennel_club" });
    expect(res.status).toBe(409);
    expect(await names()).toEqual(["Registry One", "Registry Two"]);
  });

  it("answers 409 to renaming one to a name in use", async () => {
    const [two] = await db.select().from(organizations).where(eq(organizations.name, "Registry Two"));
    const res = await send("PATCH", `/organizations/${two.id}`, { name: "Registry One" });
    expect(res.status).toBe(409);
    expect(await names()).toEqual(["Registry One", "Registry Two"]);
  });

  it("still saves an organization under its own name", async () => {
    const [two] = await db.select().from(organizations).where(eq(organizations.name, "Registry Two"));
    const res = await send("PATCH", `/organizations/${two.id}`, { name: "Registry Two", country: "NZ" });
    expect(res.status).toBe(200);
  });

  it("reuses an organization of that name when a scanned registration names it", async () => {
    await withRollback(async (tx) => {
      const { clubAId } = await withClub(tx);
      // Not a kennel club, so matching by type does not find it first.
      const [existing] = await tx
        .insert(organizations)
        .values({ club_id: clubAId, name: "Test Registry (TR)", type: "grading_body" })
        .returning();

      const [registration] = await autoCreateMissingOrgs(tx, clubAId, [
        {
          organization_id: null,
          organization_name: "Test Registry",
          organization_abbreviation: "TR",
          organization_country: "US",
        } as Parameters<typeof autoCreateMissingOrgs>[2][number],
      ]);

      expect(registration.organization_id).toBe(existing.id);
    });
  });

  describe("scores of a test's grading organizations", () => {
    const thresholds = { auto_dq: 10, poor: 20, fair: 40, good: 80 };
    const settings = {
      result_schema: { type: "enum" as const, options: ["Pass"], score_config: { score_map: { Pass: 90 } } },
      confidence: 6,
      thresholds,
    };

    /** A test graded by both registries, with the same settings for each. */
    const gradedTest = async () => {
      const orgs = await db
        .select()
        .from(organizations)
        .where(eq(organizations.club_id, clubId))
        .orderBy(organizations.name);
      const [test] = await db
        .insert(healthTestTypes)
        .values({ club_id: clubId, name: "Hips", short_name: "Hips", category: "orthopedic", result_options: ["Pass"] })
        .returning();
      await db
        .insert(healthTestTypeOrgs)
        .values(orgs.map((o) => ({ health_test_type_id: test.id, organization_id: o.id, ...settings })));
      const links = async () =>
        new Map(
          (
            await db.select().from(healthTestTypeOrgs).where(eq(healthTestTypeOrgs.health_test_type_id, test.id))
          ).map(({ organization_id, result_schema, confidence, thresholds }) => [
            organization_id,
            { result_schema, confidence, thresholds },
          ])
        );
      return { test, one: orgs[0].id, two: orgs[1].id, links };
    };

    it("survive opening a test in the editor and saving it", async () => {
      const { test, one, two, links } = await gradedTest();
      const list = (await (await send("GET", "/health-test-types")).json()) as {
        data: { id: string; grading_orgs: Record<string, unknown>[] }[];
      };
      const shown = list.data.find((t) => t.id === test.id)!;

      // What the editor sends: each organization as listed, null where a value is missing.
      const res = await send("PATCH", `/health-test-types/${test.id}`, {
        description: "Edited",
        grading_orgs: shown.grading_orgs.map((o) => ({
          organization_id: o.id,
          result_schema: o.result_schema ?? null,
          confidence: o.confidence ?? null,
          thresholds: o.thresholds ?? null,
        })),
      });

      expect(res.status).toBe(200);
      expect(await links()).toEqual(new Map([[one, settings], [two, settings]]));
    });

    it("are saved when edited", async () => {
      const { test, one, links } = await gradedTest();
      const edited = { ...settings, confidence: 2, thresholds: { ...thresholds, good: 85 } };

      const res = await send("PATCH", `/health-test-types/${test.id}`, {
        grading_orgs: [{ organization_id: one, ...edited }],
      });

      const body = (await res.json()) as { health_test_type: { grading_orgs: object[] } };
      expect(body.health_test_type.grading_orgs).toEqual([expect.objectContaining(edited)]);
      expect(await links()).toEqual(new Map([[one, edited]]));
    });

    it("are kept where a request leaves them out", async () => {
      const { test, one, two, links } = await gradedTest();

      await send("PATCH", `/health-test-types/${test.id}`, {
        grading_orgs: [{ organization_id: one, confidence: 2 }, { organization_id: two }],
      });
      expect(await links()).toEqual(new Map([[one, { ...settings, confidence: 2 }], [two, settings]]));

      await send("PATCH", `/health-test-types/${test.id}`, { grading_org_ids: [two] });
      expect(await links()).toEqual(new Map([[two, settings]]));
    });

    it("are saved for a new test", async () => {
      const { one } = await gradedTest();
      const res = await send("POST", "/health-test-types", {
        name: "Eyes",
        short_name: "Eyes",
        category: "vision",
        result_options: ["Pass"],
        grading_orgs: [{ organization_id: one, ...settings }],
      });
      const { health_test_type } = (await res.json()) as { health_test_type: { id: string } };
      const [link] = await db
        .select()
        .from(healthTestTypeOrgs)
        .where(eq(healthTestTypeOrgs.health_test_type_id, health_test_type.id));
      expect(link).toMatchObject(settings);
    });
  });
});
