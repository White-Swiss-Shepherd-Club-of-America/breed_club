/**
 * Checking listed parents against DNA, through the real app.
 *
 * Rows are committed, as in genetics.int.test.ts, so both files take the same
 * lock and every DNA row and marker list is removed before each test.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
  CONSENT_VERSION,
  encodeChromPos,
  pack,
} from "@breed-club/shared/genetics";
import worker from "../index.js";
import {
  clubs,
  contacts,
  dogAuditLogs,
  dogGeneticResults,
  dogGenotypes,
  dogs,
  geneticMarkerLists,
  members,
  membershipTiers,
  parentageChecks,
} from "../db/schema.js";
import * as parentage from "../lib/genetics/parentage.js";
import { rebuildCore } from "../lib/genetics/store.js";
import { createTestAuth } from "../test/auth.js";
import { createFakeBucket } from "../test/bucket.js";
import { getTestDb, lockDnaTables, TEST_DATABASE_URL } from "../test/db.js";
import { hasDb } from "../test/setup.js";
import { syntheticDog, type SyntheticDog } from "../test/synthetic-dna.js";

/** Lets one test make the checks fail while every other test runs them for real. */
const broken = vi.hoisted(() => ({ checks: false }));
vi.mock("../lib/genetics/parentage.js", async (original) => {
  const real = await original<typeof import("../lib/genetics/parentage.js")>();
  return {
    ...real,
    runNeededParentChecks: (...args: Parameters<typeof real.runNeededParentChecks>) =>
      broken.checks
        ? Promise.reject(new Error("checks are down"))
        : real.runNeededParentChecks(...args),
  };
});

// Enough for a verdict: at least 10,000 markers on chromosomes 1 to 38.
const SMALL = 11_000;
const LARGE = 13_500;

const grandsire = syntheticDog({ seed: 11, markers: SMALL, sex: "male" });
const granddam = syntheticDog({ seed: 12, markers: SMALL, sex: "female" });
const littermates = (seed: number, markers = SMALL) =>
  syntheticDog({ seed, markers, sex: "male", parents: [grandsire, granddam] });
const sireDna = littermates(13);
const brotherDna = littermates(14);
const damDna = syntheticDog({ seed: 15, markers: SMALL, sex: "female" });
const pupOf = (markers: number) =>
  syntheticDog({ seed: 16, markers, sex: "male", parents: [sireDna, damDna] });
const pupDna = pupOf(SMALL);
const grandpupDna = syntheticDog({
  seed: 18,
  markers: SMALL,
  sex: "female",
  parents: [pupDna, syntheticDog({ seed: 17, markers: SMALL, sex: "female" })],
});

const { publicKey, token } = createTestAuth();
type Who = "owner" | "stranger" | "viewer" | "admin";
const WHO: Who[] = ["owner", "stranger", "viewer", "admin"];

interface Listed {
  id: string;
  dog: { id: string; name: string };
  parent: { id: string; name: string };
  role: string;
  verdict: string;
  oppositePct: number;
  trioPct: number | null;
  outcome: string | null;
  note: string | null;
}

describe.skipIf(!hasDb)("parent checks", () => {
  const db = getTestDb();
  const nonce = randomUUID().slice(0, 8);
  const env = {
    DATABASE_URL: TEST_DATABASE_URL,
    CLUB_SLUG: `parents-${nonce}`,
    CLERK_SECRET_KEY: "sk_test_offline",
    CLERK_JWT_KEY: publicKey,
    CERTIFICATES_BUCKET: createFakeBucket(),
  };
  let clubId: string;
  let otherClubId: string;
  const contactId = {} as Record<Who, string>;
  const memberId = {} as Record<Who, string>;
  const checksums = new Set<string>();
  let unlock: () => Promise<void>;
  let names = 0;

  const user = (who: Who) => `user_${who}_${nonce}`;

  function call(method: string, path: string, who?: Who, body?: unknown) {
    return worker.fetch(
      new Request(`http://localhost/api/genetics${path}`, {
        method,
        body:
          body === undefined || body instanceof FormData ? (body as FormData) : JSON.stringify(body),
        headers: who ? { Authorization: `Bearer ${token(user(who))}` } : {},
      }),
      env as never
    );
  }

  async function newDog(
    values: Partial<typeof dogs.$inferInsert> = {},
    owner: Who = "owner"
  ): Promise<string> {
    const [dog] = await db
      .insert(dogs)
      .values({
        club_id: clubId,
        registered_name: `Synthetic ${nonce} ${++names}`,
        owner_id: contactId[owner],
        status: "approved",
        ...values,
      })
      .returning({ id: dogs.id });
    return dog.id;
  }

  async function upload(dogId: string, dna: SyntheticDog, as: Who = "admin") {
    const chromPos = encodeChromPos(dna.markers);
    const markerNames = dna.markers.names.join("\n");
    const checksum = Buffer.from(
      await crypto.subtle.digest("SHA-256", Buffer.concat([chromPos, Buffer.from(markerNames)]))
    ).toString("hex");
    checksums.add(checksum);
    const data = new FormData();
    const fields = {
      original: new Blob([`1 original ${dogId}`]),
      genotypes: new Blob([pack(dna.codes) as BlobPart]),
      markerListChecksum: checksum,
      chromPos: new Blob([chromPos as BlobPart]),
      markerNames,
      consent: "true",
      consentVersion: CONSENT_VERSION,
      researchConsent: "false",
    };
    for (const [key, value] of Object.entries(fields)) data.set(key, value);
    const res = await call("POST", `/dogs/${dogId}/dna`, as, data);
    expect(res.status).toBe(201);
  }

  async function dogWith(dna: SyntheticDog, values: Partial<typeof dogs.$inferInsert> = {}) {
    const id = await newDog(values);
    await upload(id, dna);
    return id;
  }

  const relist = (dogId: string, values: { sire_id?: string | null; dam_id?: string | null }) =>
    db.update(dogs).set(values).where(eq(dogs.id, dogId));

  async function parents(dogId: string, who: Who = "owner") {
    const res = await call("GET", `/dogs/${dogId}`, who);
    expect(res.status).toBe(200);
    return ((await res.json()) as { parents: parentage.ParentStatus[] }).parents;
  }
  const statuses = async (dogId: string) =>
    Object.fromEntries((await parents(dogId)).map((p) => [p.role, p.status]));

  async function review(who: Who = "viewer") {
    const res = await call("GET", "/parentage", who);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    return ((await res.json()) as { checks: Listed[] }).checks;
  }

  const patch = (id: string, body: unknown, who: Who = "viewer") =>
    call("PATCH", `/parentage/${id}`, who, body);

  /** The first review of a check: nothing was recorded before it. */
  const record = (outcome: string, note?: string) => ({
    outcome,
    previousOutcome: null,
    ...(note === undefined ? {} : { note, previousNote: null }),
  });

  const fitsRequest = (id: string, who?: Who) => call("GET", `/parentage/${id}/fits`, who);
  async function fitsOf(id: string) {
    const res = await fitsRequest(id, "viewer");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    return ((await res.json()) as { fits: { id: string; name: string }[] }).fits.map((f) => f.id);
  }

  const storedChecks = (dogId: string) =>
    db.select().from(parentageChecks).where(eq(parentageChecks.dog_id, dogId));

  async function clearDna() {
    const ids = db
      .select({ id: dogs.id })
      .from(dogs)
      .where(inArray(dogs.club_id, [clubId, otherClubId]));
    await db.delete(parentageChecks).where(inArray(parentageChecks.dog_id, ids));
    await db.delete(dogGeneticResults).where(inArray(dogGeneticResults.dog_id, ids));
    await db.delete(dogGenotypes).where(inArray(dogGenotypes.dog_id, ids));
    if (checksums.size) {
      await db.delete(geneticMarkerLists).where(inArray(geneticMarkerLists.checksum, [...checksums]));
    }
  }

  beforeAll(async () => {
    unlock = await lockDnaTables();
    const [club, other] = await db
      .insert(clubs)
      .values([
        { name: `Parent Club ${nonce}`, slug: env.CLUB_SLUG, breed_name: "Test Breed" },
        { name: `Other Club ${nonce}`, slug: `parents-other-${nonce}`, breed_name: "Test Breed" },
      ])
      .returning({ id: clubs.id });
    clubId = club.id;
    otherClubId = other.id;
    await db.insert(membershipTiers).values([
      { club_id: clubId, slug: "member", label: "Member", level: 20 },
      { club_id: clubId, slug: "admin", label: "Admin", level: 100 },
    ]);
    for (const who of WHO) {
      const [contact] = await db
        .insert(contacts)
        .values({ club_id: clubId, full_name: `${who} ${nonce}` })
        .returning({ id: contacts.id });
      const [member] = await db
        .insert(members)
        .values({
          club_id: clubId,
          contact_id: contact.id,
          clerk_user_id: user(who),
          tier: who === "admin" ? "admin" : "member",
          membership_status: "active",
          can_view_genetics: who === "viewer",
        })
        .returning({ id: members.id });
      contactId[who] = contact.id;
      memberId[who] = member.id;
    }
  }, 120_000);

  beforeEach(async () => {
    broken.checks = false;
    env.CERTIFICATES_BUCKET = createFakeBucket();
    // Dogs too, so that candidates from one test never appear in the next.
    await clearDna();
    await db.delete(dogAuditLogs).where(eq(dogAuditLogs.club_id, clubId));
    await db.delete(dogs).where(inArray(dogs.club_id, [clubId, otherClubId]));
  });

  afterAll(async () => {
    if (!clubId) return;
    const both = [clubId, otherClubId];
    await clearDna();
    await db.delete(dogAuditLogs).where(inArray(dogAuditLogs.club_id, both));
    await db.delete(dogs).where(inArray(dogs.club_id, both));
    await db.delete(members).where(inArray(members.club_id, both));
    await db.delete(contacts).where(inArray(contacts.club_id, both));
    await db.delete(membershipTiers).where(inArray(membershipTiers.club_id, both));
    await db.delete(clubs).where(inArray(clubs.id, both));
    await unlock();
  });

  /** A pup listed with its sire's full brother; the true sire has DNA too. */
  async function wrongSire(sireValues: Partial<typeof dogs.$inferInsert> = {}) {
    const sire = await dogWith(sireDna, sireValues);
    const brother = await dogWith(brotherDna);
    const pup = await dogWith(pupDna, { sire_id: brother, date_of_birth: "2024-05-01" });
    return { sire, brother, pup };
  }

  describe("statuses and the review list", () => {
    it("finds the true sire consistent and lists nothing", async () => {
      const sire = await dogWith(sireDna);
      const pup = await dogWith(pupDna, { sire_id: sire });
      const [{ registered_name }] = await db.select().from(dogs).where(eq(dogs.id, sire));
      expect(await parents(pup)).toEqual([
        { role: "sire", parentName: registered_name, status: "consistent", outcome: null },
      ]);
      expect(await review()).toEqual([]);
    });

    it("shows a sire's full brother as a mismatch and offers the true sire to the club only", async () => {
      const { sire, brother, pup } = await wrongSire();
      const owner = await parents(pup);
      expect(owner).toEqual([
        { role: "sire", parentName: expect.any(String), status: "mismatch", outcome: null },
      ]);
      expect(JSON.stringify(owner)).not.toContain(sire);
      expect(await parents(pup, "viewer")).toEqual(owner);

      const checks = await review();
      expect(checks).toEqual([
        {
          id: expect.any(String),
          dog: { id: pup, name: expect.any(String) },
          parent: { id: brother, name: owner[0].parentName },
          role: "sire",
          verdict: "mismatch",
          oppositePct: expect.any(Number),
          trioPct: null,
          outcome: null,
          note: null,
        },
      ]);
      expect(await fitsOf(checks[0].id)).toEqual([sire]);
      expect(checks[0].oppositePct).toBeGreaterThan(0.3);
    });

    it("hides the pup from the listed parent's owner", async () => {
      const sire = await newDog({}, "stranger");
      await upload(sire, sireDna);
      const pup = await dogWith(pupDna, { sire_id: sire });
      expect((await call("GET", `/dogs/${pup}`, "stranger")).status).toBe(404);
    });

    it("refuses both parentage routes without the permission", async () => {
      const { pup } = await wrongSire();
      await parents(pup);
      const [check] = await storedChecks(pup);
      for (const who of ["stranger", "owner", undefined] as const) {
        const list = await call("GET", "/parentage", who);
        const change = await call("PATCH", `/parentage/${check.id}`, who, record("unresolved"));
        const fits = await fitsRequest(check.id, who);
        for (const res of [list, change, fits]) {
          expect(res.status).toBe(403);
          expect(res.headers.get("Cache-Control")).toBe("private, no-store");
        }
      }
      expect((await storedChecks(pup))[0].outcome).toBeNull();
    });

    it("says when a parent has no DNA, and nothing when the dog has none", async () => {
      const sire = await newDog();
      const dam = await dogWith(damDna);
      const pup = await dogWith(pupDna, { sire_id: sire, dam_id: dam });
      expect(await statuses(pup)).toEqual({ sire: "no_dna", dam: "consistent" });
      const bare = await newDog({ sire_id: dam, dam_id: dam });
      expect(await parents(bare)).toEqual([]);
    });

    it("compares a pup and sire tested on different chip versions", async () => {
      const sire = await dogWith(sireDna);
      const pup = await dogWith(pupOf(LARGE), { sire_id: sire });
      expect(await statuses(pup)).toEqual({ sire: "consistent" });
    });

    it("is pending while one of the pair waits for the core list", async () => {
      const pup = await dogWith(pupOf(LARGE));
      const sire = await newDog();
      await upload(sire, sireDna);
      // The smaller list is now the core; put the pup back to waiting for it.
      const [{ marker_list_id }] = await db
        .select()
        .from(dogGenotypes)
        .where(eq(dogGenotypes.dog_id, pup));
      await db
        .update(dogGenotypes)
        .set({ core_list_id: marker_list_id, core_genotypes: pack(pupOf(LARGE).codes) })
        .where(eq(dogGenotypes.dog_id, pup));
      await relist(pup, { sire_id: sire });
      expect(await statuses(pup)).toEqual({ sire: "pending" });
      expect(await storedChecks(pup)).toEqual([]);
    });

    it("follows a sire corrected directly in the database", async () => {
      const { sire, pup } = await wrongSire();
      expect(await statuses(pup)).toEqual({ sire: "mismatch" });
      await relist(pup, { sire_id: sire });
      expect(await statuses(pup)).toEqual({ sire: "consistent" });
      expect(await review()).toEqual([]);
    });

    it("finds a sire consistent again after he was swapped out and back", async () => {
      const sire = await dogWith(sireDna);
      const dam = await dogWith(damDna);
      const wrong = await dogWith(damDna);
      const pup = await dogWith(pupDna, { sire_id: sire, dam_id: dam });
      expect(await statuses(pup)).toEqual({ sire: "consistent", dam: "consistent" });
      await relist(pup, { dam_id: null, sire_id: wrong });
      await relist(pup, { dam_id: dam });
      expect(await statuses(pup)).toEqual({ sire: "unclear", dam: "unclear" });
      await relist(pup, { sire_id: sire });
      expect(await statuses(pup)).toEqual({ sire: "consistent", dam: "consistent" });
      expect(await review()).toEqual([]);
    });
  });

  describe("a dog the club has not approved", () => {
    /** The whole response, with the listed parents' names blanked. */
    async function seen(dogId: string) {
      const res = await call("GET", `/dogs/${dogId}`, "owner");
      const body = (await res.json()) as { parents: parentage.ParentStatus[] };
      for (const parent of body.parents) parent.parentName = "";
      return { status: res.status, body };
    }
    const hidden = { parentName: "", status: "pending", outcome: null };
    const approve = (id: string) =>
      db.update(dogs).set({ status: "approved" }).where(eq(dogs.id, id));

    it("tells its owner nothing about a listed parent, whatever is on file", async () => {
      const sire = await dogWith(sireDna);
      const brother = await dogWith(brotherDna);
      const bare = await newDog();
      const pup = await dogWith(pupDna, { status: "pending" });
      const responses = [];
      for (const listed of [sire, brother, bare]) {
        await relist(pup, { sire_id: listed });
        responses.push(await seen(pup));
      }
      expect(responses[0].status).toBe(200);
      expect(responses[0].body.parents).toEqual([{ role: "sire", ...hidden }]);
      expect(responses[1]).toEqual(responses[0]);
      expect(responses[2]).toEqual(responses[0]);
    });

    it("says the same of a dam and of both parents together", async () => {
      const notTheSire = await dogWith(damDna);
      const dam = await dogWith(damDna);
      const pup = await dogWith(pupDna, {
        status: "rejected",
        sire_id: notTheSire,
        dam_id: dam,
      });
      expect((await seen(pup)).body.parents).toEqual([
        { role: "sire", ...hidden },
        { role: "dam", ...hidden },
      ]);
    });

    it("shows a genetics viewer the results and the mismatch in the review list", async () => {
      const sire = await dogWith(sireDna);
      const brother = await dogWith(brotherDna);
      const bare = await newDog();
      const pup = await dogWith(pupDna, { status: "pending", sire_id: sire });
      for (const [listed, status] of [
        [sire, "consistent"],
        [brother, "mismatch"],
        [bare, "no_dna"],
      ]) {
        await relist(pup, { sire_id: listed });
        expect(await parents(pup, "viewer")).toMatchObject([{ status }]);
        expect(await parents(pup, "admin")).toMatchObject([{ status }]);
      }
      await relist(pup, { sire_id: brother });
      expect(await review()).toMatchObject([{ dog: { id: pup }, verdict: "mismatch" }]);
    });

    it("is not compared when someone who may not see all dogs opens or uploads", async () => {
      const sire = await dogWith(sireDna);
      const dam = await dogWith(damDna);
      const pup = await dogWith(pupDna, { status: "pending" });
      await relist(pup, { sire_id: sire, dam_id: dam });
      // Otherwise the time a request takes would tell which listed parents have DNA.
      for (const id of [sire, pup]) {
        await parents(id);
        expect(await storedChecks(pup)).toEqual([]);
        await upload(id, id === sire ? sireDna : pupDna, "owner");
        expect(await storedChecks(pup)).toEqual([]);
      }
      await parents(sire, "admin");
      expect(await storedChecks(pup)).toHaveLength(2);
    });

    it("shows its owner the result and the review once it is approved", async () => {
      const brother = await dogWith(brotherDna);
      const pup = await dogWith(pupDna, { status: "pending", sire_id: brother });
      const [check] = await review();
      expect((await patch(check.id, record("wrong_pedigree"))).status).toBe(200);

      expect((await seen(pup)).body.parents).toEqual([{ role: "sire", ...hidden }]);
      const changed = await call("PATCH", `/dogs/${pup}/consent`, "owner", {
        researchConsent: true,
      });
      expect(await changed.json()).toMatchObject({
        parents: [{ status: "pending", outcome: null }],
      });

      await approve(pup);
      expect(await parents(pup)).toMatchObject([
        { status: "mismatch", outcome: "wrong_pedigree" },
      ]);
    });
  });

  describe("both parents", () => {
    /** The "sire" was sent the dam's file: fine one at a time, impossible together. */
    async function damTwice() {
      const sire = await dogWith(damDna);
      const dam = await dogWith(damDna);
      const pup = await dogWith(pupDna, { sire_id: sire, dam_id: dam });
      return { sire, dam, pup };
    }

    it("calls both unclear when each fits alone and the two cannot together", async () => {
      const { pup } = await damTwice();
      expect(await statuses(pup)).toEqual({ sire: "unclear", dam: "unclear" });
      const checks = await review();
      expect(checks.map((c) => c.role).sort()).toEqual(["dam", "sire"]);
      for (const check of checks) {
        expect(check.trioPct).toBeGreaterThan(0.3);
        expect(check.oppositePct).toBeLessThan(0.1);
      }
    });

    it("clears the dam once the wrong sire is corrected", async () => {
      const { pup } = await damTwice();
      const right = await dogWith(sireDna);
      await relist(pup, { sire_id: right });
      expect(await statuses(pup)).toEqual({ sire: "consistent", dam: "consistent" });
    });

    it("clears the dam once the wrong sire is removed", async () => {
      const { pup } = await damTwice();
      await relist(pup, { sire_id: null });
      expect(await statuses(pup)).toEqual({ dam: "consistent" });
    });

    const removeDna = async (dogId: string) =>
      expect((await call("DELETE", `/dogs/${dogId}`, "admin")).status).toBe(204);

    it("drops a flag that rested on the deleted parent's DNA", async () => {
      const { sire, dam, pup } = await damTwice();
      await parents(pup);
      expect(await storedChecks(pup)).toHaveLength(2);
      await removeDna(sire);
      expect(await storedChecks(pup)).toEqual([]);
      expect(await statuses(pup)).toEqual({ sire: "no_dna", dam: "consistent" });
      expect((await storedChecks(pup)).map((c) => c.parent_id)).toEqual([dam]);
    });

    it.each(["sire", "dam"] as const)(
      "forgets the figure made from a deleted %s, keeping the other parent's check",
      async (gone) => {
        // A wrong sire and the right dam: the pair does not fit together.
        const ids = { sire: await dogWith(brotherDna), dam: await dogWith(damDna) };
        const pup = await dogWith(pupDna, { sire_id: ids.sire, dam_id: ids.dam });
        const flagged = (await review()).find((c) => c.role === "sire")!;
        expect((await patch(flagged.id, record("unresolved", "asked"))).status).toBe(200);
        const other = gone === "sire" ? "dam" : "sire";
        const find = async () => (await storedChecks(pup)).find((c) => c.role === other)!;
        const before = await find();
        expect(before.trio_pct).toBeGreaterThan(0.3);

        await removeDna(ids[gone]);
        expect(await storedChecks(pup)).toEqual([{ ...before, trio_pct: null }]);
      }
    );

    it("never serves a trio figure from a file that has been replaced", async () => {
      const { sire, pup } = await damTwice();
      await parents(pup);
      // Replace the file without letting any check run.
      broken.checks = true;
      await upload(sire, sireDna);
      expect(await statuses(pup)).toEqual({ sire: "pending", dam: "pending" });
      expect(await review()).toEqual([]);
      broken.checks = false;
      expect(await statuses(pup)).toEqual({ sire: "consistent", dam: "consistent" });
    });

    it("keeps a review when only the other parent's arrival caused the recheck", async () => {
      const { pup } = await wrongSire();
      const dam = await newDog();
      await relist(pup, { dam_id: dam });
      const [check] = await review();
      expect((await patch(check.id, record("unresolved", "asked"))).status).toBe(200);
      await upload(dam, damDna);
      expect(await statuses(pup)).toEqual({ sire: "mismatch", dam: "consistent" });
      const [after] = await review();
      expect(after).toMatchObject({ id: check.id, outcome: "unresolved", note: "asked" });
      expect(after.trioPct).not.toBeNull();
    });
  });

  describe("reviews", () => {
    it("shows the owner the outcome and never the note or candidates", async () => {
      const { sire, pup } = await wrongSire();
      const [check] = await review();
      const res = await patch(check.id, record("wrong_pedigree", "  private remark  "));
      expect(res.status).toBe(200);
      const owner = await (await call("GET", `/dogs/${pup}`, "owner")).text();
      expect(owner).toContain('"outcome":"wrong_pedigree"');
      for (const secret of ["private remark", "fits", "oppositePct", "trioPct", "review", sire]) {
        expect(owner).not.toContain(secret);
      }
      const [listed] = await review();
      expect(listed).toMatchObject({ outcome: "wrong_pedigree", note: "private remark" });
      expect(listed).not.toHaveProperty("fits");
      // Candidates can still be looked up once reviewed.
      expect(await fitsOf(check.id)).toEqual([sire]);
      const [stored] = await storedChecks(pup);
      expect(stored.reviewed_by).toBe(memberId.viewer);
      expect(stored.reviewed_at).toBeInstanceOf(Date);
    });

    it("reopens a review", async () => {
      const { pup } = await wrongSire();
      const [check] = await review();
      await patch(check.id, record("unresolved", "waiting"));
      const clear = { outcome: null, previousOutcome: "unresolved" };
      expect((await patch(check.id, clear)).status).toBe(200);
      const [listed] = await review();
      expect(listed).toMatchObject({ outcome: null, note: "waiting" });
      expect((await storedChecks(pup))[0]).toMatchObject({ reviewed_by: null, reviewed_at: null });
    });

    /** A check the admin has reviewed, after the viewer's page loaded it unreviewed. */
    async function reviewedByAdmin() {
      const { pup } = await wrongSire();
      const [check] = await review();
      await patch(check.id, record("wrong_file", "theirs"), "admin");
      const stored = async () => (await storedChecks(pup))[0];
      return { check, stored, before: await stored() };
    }

    it("saves a note alone and keeps another reviewer's outcome and name", async () => {
      const { check, stored, before } = await reviewedByAdmin();
      const res = await patch(check.id, { note: "mine", previousNote: "theirs" });
      expect(await res.json()).toEqual({ id: check.id, outcome: "wrong_file" });
      expect(await stored()).toEqual({ ...before, note: "mine" });
      expect(before.reviewed_by).toBe(memberId.admin);
    });

    it.each([
      ["outcome", record("unresolved")],
      ["note", { note: "mine", previousNote: null }],
      [
        "note, sent with a current outcome",
        {
          outcome: "unresolved",
          previousOutcome: "wrong_file",
          note: "mine",
          previousNote: null,
        },
      ],
    ])("saves nothing over a changed %s", async (_, body) => {
      const { check, stored, before } = await reviewedByAdmin();
      const res = await patch(check.id, body);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: { code: "REVIEW_CHANGED" } });
      expect(await stored()).toEqual(before);
    });

    it("saves again from the current values", async () => {
      const { check, stored } = await reviewedByAdmin();
      const body = {
        outcome: "unresolved",
        previousOutcome: "wrong_file",
        note: "mine",
        previousNote: "theirs",
      };
      expect((await patch(check.id, body)).status).toBe(200);
      expect(await stored()).toMatchObject({
        outcome: "unresolved",
        note: "mine",
        reviewed_by: memberId.viewer,
      });
    });

    it("refuses a request that changes nothing", async () => {
      const { check, stored, before } = await reviewedByAdmin();
      for (const body of [
        {},
        { outcome: "wrong_file", previousOutcome: "wrong_file" },
        { note: " theirs ", previousNote: "theirs" },
      ]) {
        expect((await patch(check.id, body)).status).toBe(400);
      }
      expect(await stored()).toEqual(before);
    });

    it("clears the outcome when the file is replaced by the right one", async () => {
      const sire = await dogWith(brotherDna);
      const pup = await dogWith(pupDna, { sire_id: sire });
      const [check] = await review();
      await patch(check.id, record("wrong_file", "mixed up"));
      await upload(sire, sireDna);
      expect(await parents(pup)).toMatchObject([{ status: "consistent", outcome: null }]);
      expect((await storedChecks(pup))[0]).toMatchObject({
        outcome: null,
        note: null,
        reviewed_by: null,
        reviewed_at: null,
      });
      // The reviewer's page still has the old result on it.
      expect((await patch(check.id, record("wrong_pedigree"))).status).toBe(404);
    });

    it("answers 404 for a check that is not current or not in this club", async () => {
      const { sire, pup } = await wrongSire();
      const [check] = await review();
      await relist(pup, { sire_id: sire });
      const body = record("unresolved");
      for (const id of [check.id, randomUUID(), "not-a-uuid"]) {
        expect((await patch(id, body)).status).toBe(404);
        expect((await fitsRequest(id, "viewer")).status).toBe(404);
      }
      await relist(pup, { sire_id: check.parent.id });
      await db.update(dogs).set({ club_id: otherClubId }).where(eq(dogs.id, pup));
      expect((await patch(check.id, body)).status).toBe(404);
      expect((await fitsRequest(check.id, "viewer")).status).toBe(404);
      expect(await review()).toEqual([]);
      expect((await storedChecks(pup))[0].outcome).toBeNull();
    });

    it("refuses an unknown outcome and an over-long note", async () => {
      await wrongSire();
      const [check] = await review();
      for (const body of [
        record("guilty"),
        record("unresolved", "x".repeat(2001)),
        // A change must say what it was changed from.
        { outcome: "unresolved" },
        { note: "asked" },
      ]) {
        expect((await patch(check.id, body)).status).toBe(422);
      }
      const longest = record("unresolved", ` ${"x".repeat(2000)} `);
      expect((await patch(check.id, longest)).status).toBe(200);
    });

    it("lists mismatches before unclear pairs", async () => {
      const sire = await dogWith(damDna);
      const dam = await dogWith(damDna);
      await dogWith(pupDna, { registered_name: "Aaa", sire_id: sire, dam_id: dam });
      const brother = await dogWith(brotherDna);
      await dogWith(pupDna, { registered_name: "Zzz", sire_id: brother });
      expect((await review()).map((c) => c.verdict)).toEqual(["mismatch", "unclear", "unclear"]);
    });
  });

  describe("candidates", () => {
    const fits = async () => fitsOf((await review())[0].id);

    it("leaves out a dog registered as the wrong sex", async () => {
      await wrongSire({ sex: "female" });
      expect(await fits()).toEqual([]);
    });

    it.each(["2024-05-01", "2025-01-01"])("leaves out a dog born %s, not before the pup", async (born) => {
      await wrongSire({ date_of_birth: born });
      expect(await fits()).toEqual([]);
    });

    it("keeps a dog of the right sex born before the pup", async () => {
      const { sire } = await wrongSire({ sex: "male", date_of_birth: "2020-01-01" });
      expect(await fits()).toEqual([sire]);
    });

    it("leaves out copies of the pup's own DNA, its offspring and its listed dam", async () => {
      const { sire, pup } = await wrongSire();
      await dogWith(pupDna);
      await dogWith(grandpupDna, { sire_id: pup });
      const offspring = await dogWith(sireDna, { dam_id: pup });
      expect(await fits()).toEqual([sire]);
      // As the listed dam, the true sire's DNA is not offered either.
      await relist(pup, { dam_id: sire });
      const offered = (await Promise.all((await review()).map((c) => fitsOf(c.id)))).flat();
      expect(offered).not.toContain(sire);
      expect(offered).not.toContain(offspring);
    });

    it("leaves out a full brother of the true sire", async () => {
      const { sire, pup } = await wrongSire();
      // With another brother listed, the first one is free to be offered, and is not.
      await relist(pup, { sire_id: await dogWith(littermates(20)) });
      expect(await fits()).toEqual([sire]);
    });
  });

  describe("after the core list changes", () => {
    it("rechecks a pair that a bad smaller list left undecided", async () => {
      const brother = await dogWith(brotherDna);
      const pup = await dogWith(pupDna);
      // Fewer than 10,000 on chromosomes 1 to 38, yet the smallest list on file.
      const bad = await dogWith(syntheticDog({ seed: 30, markers: 10_000 }));
      await rebuildCore(db, clubId, { limit: 10 });
      // Listed only now, so the pair is first compared on the bad list.
      await relist(pup, { sire_id: brother });
      expect(await statuses(pup)).toEqual({ sire: "insufficient" });
      expect(await review()).toEqual([]);

      expect((await call("DELETE", `/dogs/${bad}`, "admin")).status).toBe(204);
      await rebuildCore(db, clubId, { limit: 10 });
      expect((await review()).map((c) => [c.dog.id, c.verdict])).toEqual([[pup, "mismatch"]]);
    });
  });

  describe("a rebuild during a comparison", () => {
    it("stores nothing made from the old core genotypes", async () => {
      const sire = await dogWith(sireDna);
      const pup = await dogWith(pupDna);
      const other = await dogWith(pupOf(LARGE));
      await relist(pup, { sire_id: sire });
      const genotypes = new parentage.GenotypeCache();
      await genotypes.load(db, [pup, sire]);
      const [{ marker_list_id }] = await db
        .select()
        .from(dogGenotypes)
        .where(eq(dogGenotypes.dog_id, other));
      await db
        .update(dogGenotypes)
        .set({ core_list_id: marker_list_id })
        .where(inArray(dogGenotypes.dog_id, [pup, sire]));
      expect(await parentage.runNeededParentChecks(db, clubId, { limit: 5, genotypes })).toBe(0);
      expect(await storedChecks(pup)).toEqual([]);
    });
  });

  describe("odd pedigrees", () => {
    it("calls both unclear when one dog is listed as sire and dam", async () => {
      const sire = await dogWith(sireDna);
      const pup = await dogWith(pupDna, { sire_id: sire, dam_id: sire });
      expect(await statuses(pup)).toEqual({ sire: "unclear", dam: "unclear" });
      expect(await review()).toHaveLength(2);
    });

    it("treats a parent recorded in another club as not listed", async () => {
      const brother = await dogWith(brotherDna);
      await db.update(dogs).set({ club_id: otherClubId }).where(eq(dogs.id, brother));
      const pup = await dogWith(pupDna, { sire_id: brother });
      expect(await parents(pup)).toEqual([]);
      expect(await review()).toEqual([]);
      expect(await storedChecks(pup)).toEqual([]);
    });
  });

  /**
   * Holds the dog's lock and makes `change`, then starts `request` and commits
   * once the request is waiting on this transaction.
   */
  async function whileDogLocked<T>(
    dogId: string,
    request: () => T | Promise<T>,
    change: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<unknown>
  ): Promise<T> {
    const other = postgres(TEST_DATABASE_URL, { max: 1 });
    let pending!: Promise<T>;
    await (drizzle(other) as unknown as typeof db).transaction(async (tx) => {
      await tx.select({ id: dogs.id }).from(dogs).where(eq(dogs.id, dogId)).for("update");
      await change(tx);
      const [{ pid }] = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      pending = Promise.resolve(request());
      await vi.waitFor(async () => {
        const blocked = await db.execute(
          sql`SELECT 1 FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`
        );
        expect(blocked.length).toBeGreaterThan(0);
      });
    });
    await other.end();
    return pending;
  }

  describe("concurrency", () => {
    it("accepts a review sent while the check is being rewritten", async () => {
      const { pup } = await wrongSire();
      const [check] = await review();
      const res = await whileDogLocked(
        pup,
        () => patch(check.id, record("unresolved")),
        async (tx) => {
          const [row] = await tx
            .delete(parentageChecks)
            .where(eq(parentageChecks.id, check.id))
            .returning();
          await tx.insert(parentageChecks).values(row);
        }
      );
      expect(res.status).toBe(200);
      expect((await storedChecks(pup))[0].outcome).toBe("unresolved");
    });

    it("refuses a review another reviewer got in ahead of", async () => {
      const { pup } = await wrongSire();
      const [check] = await review();
      const res = await whileDogLocked(
        pup,
        () => patch(check.id, record("unresolved")),
        async (tx) => {
          await tx
            .update(parentageChecks)
            .set({ outcome: "wrong_file" })
            .where(eq(parentageChecks.id, check.id));
        }
      );
      expect(res.status).toBe(409);
      expect((await storedChecks(pup))[0].outcome).toBe("wrong_file");
    });

    it("keeps one row per pair, and the review, when two runs overlap", async () => {
      const { pup } = await wrongSire();
      const dam = await newDog();
      await relist(pup, { dam_id: dam });
      const [check] = await review();
      await patch(check.id, record("unresolved", "asked"));
      broken.checks = true;
      await upload(dam, damDna);
      broken.checks = false;

      // The test connection pool holds one connection, so each run gets its own.
      const connections = [1, 2].map(() => postgres(TEST_DATABASE_URL, { max: 1 }));
      await Promise.all(
        connections.map((client) =>
          parentage.runNeededParentChecks(drizzle(client) as never, clubId, { limit: 5 })
        )
      );
      await Promise.all(connections.map((client) => client.end()));

      const rows = await storedChecks(pup);
      expect(rows.map((r) => r.role).sort()).toEqual(["dam", "sire"]);
      expect(rows.find((r) => r.role === "sire")).toMatchObject({
        id: check.id,
        outcome: "unresolved",
        note: "asked",
      });
    });
  });

  describe("when checks run", () => {
    it("checks an upload's pairs without a page being opened", async () => {
      const pup = await dogWith(pupDna);
      const sire = await newDog();
      await relist(pup, { sire_id: sire });
      await upload(sire, sireDna);
      expect(await storedChecks(pup)).toMatchObject([{ role: "sire", verdict: "consistent" }]);
    });

    it("checks pairs from the hourly job even when another job fails", async () => {
      const sire = await dogWith(sireDna);
      const pup = await dogWith(pupDna);
      await relist(pup, { sire_id: sire });
      const jobs: Promise<unknown>[] = [];
      await worker.scheduled({} as ScheduledEvent, env as never, {
        waitUntil: (job: Promise<unknown>) => jobs.push(job),
      } as unknown as ExecutionContext);
      await Promise.all(jobs);
      expect(await storedChecks(pup)).toHaveLength(1);
    });

    it("keeps pages and uploads working when the checks fail", async () => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const sire = await dogWith(sireDna);
      broken.checks = true;
      const pup = await dogWith(pupDna, { sire_id: sire });
      expect(await statuses(pup)).toEqual({ sire: "pending" });
      expect(await review()).toEqual([]);
      expect(log).toHaveBeenCalled();
      log.mockRestore();
    });

    it("does not let a dog whose check always fails use up every run", async () => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const sire = await dogWith(sireDna);
      const pups = [await dogWith(pupDna), await dogWith(pupDna)].sort();
      for (const pup of pups) await relist(pup, { sire_id: sire });
      // Dogs are otherwise taken in id order, so fail the first one.
      const name = `fail_check_${nonce}`;
      await db.execute(
        sql.raw(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'synthetic failure'; END $$`)
      );
      await db.execute(
        sql.raw(`CREATE TRIGGER ${name} BEFORE INSERT ON parentage_checks FOR EACH ROW
          WHEN (NEW.dog_id = '${pups[0]}') EXECUTE FUNCTION ${name}()`)
      );
      try {
        // Each run picks one of the two at random: forty misses will not happen.
        for (let run = 0; run < 40 && !(await storedChecks(pups[1])).length; run++) {
          await parentage.runNeededParentChecks(db, clubId, { limit: 1 });
        }
      } finally {
        await db.execute(sql.raw(`DROP FUNCTION ${name}() CASCADE`));
        log.mockRestore();
      }
      expect(await storedChecks(pups[1])).toHaveLength(1);
    });

    it("stops at the limit, counting dogs checked", async () => {
      const sire = await dogWith(sireDna);
      const first = await dogWith(pupDna);
      const second = await dogWith(pupDna);
      await relist(first, { sire_id: sire });
      await relist(second, { sire_id: sire });
      const run = () => parentage.runNeededParentChecks(db, clubId, { dogId: sire, limit: 1 });
      expect([await run(), await run(), await run()]).toEqual([1, 1, 0]);
    });

    it("stores nothing for genotypes that changed while being compared", async () => {
      const sire = await dogWith(sireDna);
      const pup = await dogWith(pupDna);
      await relist(pup, { sire_id: sire });
      const genotypes = new parentage.GenotypeCache();
      await genotypes.load(db, [pup, sire]);
      await db
        .update(dogGenotypes)
        .set({ genotype_hash: "0".repeat(64) })
        .where(eq(dogGenotypes.dog_id, sire));
      expect(await parentage.runNeededParentChecks(db, clubId, { limit: 5, genotypes })).toBe(0);
      expect(await storedChecks(pup)).toEqual([]);
    });
  });
});
