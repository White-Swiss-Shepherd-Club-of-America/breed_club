import { createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import app from "../index.js";
import { clubs, contacts, members, organizations } from "../db/schema.js";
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

describe.skipIf(!hasDb)("organization names are unique within a club", () => {
  const db = getTestDb();
  const slug = `orgs-${randomUUID().slice(0, 8)}`;
  const adminUser = `user_${slug}`;
  let clubId: string;

  const send = (method: string, path: string, body: object) =>
    app.fetch(
      new Request(`http://localhost/api/admin/organizations${path}`, {
        method,
        headers: { Authorization: `Bearer ${token(adminUser)}`, "content-type": "application/json" },
        body: JSON.stringify(body),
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
    await db.delete(organizations).where(eq(organizations.club_id, clubId));
    await db.delete(members).where(eq(members.club_id, clubId));
    await db.delete(contacts).where(eq(contacts.club_id, clubId));
    await db.delete(clubs).where(eq(clubs.id, clubId));
  });

  const names = async () =>
    (await db.select().from(organizations).where(eq(organizations.club_id, clubId))).map((o) => o.name).sort();

  it("answers 409 to creating a second one with the same name", async () => {
    const res = await send("POST", "", { name: "Registry One", type: "kennel_club" });
    expect(res.status).toBe(409);
    expect(await names()).toEqual(["Registry One", "Registry Two"]);
  });

  it("answers 409 to renaming one to a name in use", async () => {
    const [two] = await db.select().from(organizations).where(eq(organizations.name, "Registry Two"));
    const res = await send("PATCH", `/${two.id}`, { name: "Registry One" });
    expect(res.status).toBe(409);
    expect(await names()).toEqual(["Registry One", "Registry Two"]);
  });

  it("still saves an organization under its own name", async () => {
    const [two] = await db.select().from(organizations).where(eq(organizations.name, "Registry Two"));
    const res = await send("PATCH", `/${two.id}`, { name: "Registry Two", country: "NZ" });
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
});
