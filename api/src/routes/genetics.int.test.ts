/**
 * Upload, view, download and delete of a dog's DNA, through the real app.
 *
 * Rows are committed because the handlers open their own connections. Every DNA
 * row and marker list is removed before each test: the core marker list is the
 * smallest one on file, so a leftover list would change the next test.
 */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
  computeFigures,
  encodeChromPos,
  markerListChecksum,
  pack,
  type MarkerList,
} from "@breed-club/shared/genetics";
import { CONSENT_VERSION } from "@breed-club/shared/genetics";
import worker from "../index.js";
import {
  clubs,
  contacts,
  dogAuditLogs,
  dogGeneticResults,
  dogGenotypes,
  dogOwnershipTransfers,
  dogs,
  geneticMarkerLists,
  litterPups,
  litters,
  members,
  membershipTiers,
  parentageChecks,
} from "../db/schema.js";
import { getCoreList, loadGenotype, rebuildCore } from "../lib/genetics/store.js";
import { checkUpload } from "../lib/genetics/check-upload.js";
import { storeUpload } from "../lib/genetics/upload.js";
import { createTestAuth } from "../test/auth.js";
import { createFakeBucket } from "../test/bucket.js";
import { getTestDb, lockDnaTables, TEST_DATABASE_URL } from "../test/db.js";
import { hasDb } from "../test/setup.js";
import { syntheticDog, toTped, type SyntheticDog } from "../test/synthetic-dna.js";

// The hourly job also refreshes health statistics. Here that job always fails,
// which shows that it cannot stop the DNA job.
vi.mock("../lib/compute-health-stats.js", () => ({
  refreshHealthStatisticsCache: vi.fn(async () => {
    throw new Error("health statistics are down");
  }),
}));

const SMALL = 10_500;
const LARGE = 13_000;

const { publicKey, token } = createTestAuth();

type Who = "owner" | "stranger" | "approver" | "viewer" | "admin" | "registrar";
const WHO: Who[] = ["owner", "stranger", "approver", "viewer", "admin", "registrar"];

interface UploadOptions {
  as?: Who;
  /** Send the marker list even if the server has it. */
  withList?: boolean;
  fields?: Record<string, string | Blob | null>;
  original?: Uint8Array;
}

interface Parts {
  chromPos: Uint8Array;
  names: string;
  codes: Uint8Array;
}

const sha256 = async (bytes: Uint8Array) =>
  Buffer.from(await crypto.subtle.digest("SHA-256", bytes as BufferSource)).toString("hex");

const blob = (bytes: Uint8Array) => new Blob([bytes as BlobPart]);

const partsOf = (dog: SyntheticDog): Parts => ({
  chromPos: encodeChromPos(dog.markers),
  names: dog.markers.names.join("\n"),
  codes: dog.codes,
});

const checksumOfParts = ({ chromPos, names }: Parts) =>
  sha256(Buffer.concat([chromPos, Buffer.from(names)]));

describe.skipIf(!hasDb)("genetics routes", () => {
  const db = getTestDb();
  const nonce = randomUUID().slice(0, 8);
  const env = {
    DATABASE_URL: TEST_DATABASE_URL,
    CLUB_SLUG: `dna-${nonce}`,
    CLERK_SECRET_KEY: "sk_test_offline",
    CLERK_JWT_KEY: publicKey,
    CERTIFICATES_BUCKET: createFakeBucket(),
  };

  let clubId: string;
  let otherClubId: string;
  const contactId = {} as Record<Who, string>;
  const memberId = {} as Record<Who, string>;
  const checksums = new Set<string>();

  const user = (who: Who) => `user_${who}_${nonce}`;

  async function call(
    method: string,
    path: string,
    who?: Who,
    body?: BodyInit,
    headers: Record<string, string> = {}
  ): Promise<Response> {
    return worker.fetch(
      new Request(`http://localhost${path}`, {
        method,
        body,
        headers: { ...headers, ...(who ? { Authorization: `Bearer ${token(user(who))}` } : {}) },
      }),
      env as never
    );
  }

  async function newDog(
    owner: Who | null = "owner",
    values: Partial<typeof dogs.$inferInsert> = {}
  ): Promise<string> {
    const [dog] = await db
      .insert(dogs)
      .values({
        club_id: clubId,
        registered_name: `Synthetic ${randomUUID().slice(0, 8)}`,
        owner_id: owner ? contactId[owner] : null,
        status: "approved",
        ...values,
      })
      .returning({ id: dogs.id });
    return dog.id;
  }

  async function form(parts: Parts, opts: UploadOptions = {}): Promise<FormData> {
    const checksum = await checksumOfParts(parts);
    checksums.add(checksum);
    const known = await db
      .select({ id: geneticMarkerLists.id })
      .from(geneticMarkerLists)
      .where(eq(geneticMarkerLists.checksum, checksum));
    const data = new FormData();
    const fields: Record<string, string | Blob | null> = {
      original: blob(opts.original ?? new TextEncoder().encode(`1 original ${checksum}`)),
      genotypes: blob(pack(parts.codes)),
      markerListChecksum: checksum,
      ...(known.length && !opts.withList
        ? {}
        : { chromPos: blob(parts.chromPos), markerNames: parts.names }),
      sampleNumber: "S-1001",
      consent: "true",
      consentVersion: CONSENT_VERSION,
      researchConsent: "false",
      ...opts.fields,
    };
    for (const [key, value] of Object.entries(fields)) {
      if (value !== null) data.set(key, value);
    }
    return data;
  }

  const uploadParts = async (dogId: string, parts: Parts, opts: UploadOptions = {}) =>
    call("POST", `/api/genetics/dogs/${dogId}/dna`, opts.as ?? "owner", await form(parts, opts));

  const upload = (dogId: string, dna: SyntheticDog, opts: UploadOptions = {}) =>
    uploadParts(dogId, partsOf(dna), opts);

  async function uploadOk(dogId: string, dna: SyntheticDog, opts: UploadOptions = {}) {
    const res = await upload(dogId, dna, opts);
    const body = (await res.json()) as { warnings: { code: string; dogName?: string }[] };
    expect(body).toHaveProperty("warnings");
    expect(res.status).toBe(201);
    return body.warnings;
  }

  const genotypeRow = async (dogId: string) =>
    (await db.select().from(dogGenotypes).where(eq(dogGenotypes.dog_id, dogId)))[0];
  const resultRow = async (dogId: string) =>
    (await db.select().from(dogGeneticResults).where(eq(dogGeneticResults.dog_id, dogId)))[0];

  const storedLists = () =>
    db
      .select({ id: geneticMarkerLists.id })
      .from(geneticMarkerLists)
      .where(inArray(geneticMarkerLists.checksum, [...checksums, "none"]));

  async function expectNothingStored(dogId: string, lists = 0) {
    expect(await genotypeRow(dogId)).toBeUndefined();
    expect(await resultRow(dogId)).toBeUndefined();
    expect(env.CERTIFICATES_BUCKET.keys()).toEqual([]);
    expect(await storedLists()).toHaveLength(lists);
  }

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

  let unlock: () => Promise<void>;

  beforeAll(async () => {
    unlock = await lockDnaTables();
    const [club, other] = await db
      .insert(clubs)
      .values([
        { name: `DNA Club ${nonce}`, slug: env.CLUB_SLUG, breed_name: "Test Breed" },
        { name: `Other Club ${nonce}`, slug: `dna-other-${nonce}`, breed_name: "Test Breed" },
      ])
      .returning({ id: clubs.id });
    clubId = club.id;
    otherClubId = other.id;
    await db.insert(membershipTiers).values(
      [clubId, otherClubId].flatMap((id) => [
        { club_id: id, slug: "member", label: "Member", level: 20 },
        { club_id: id, slug: "admin", label: "Admin", level: 100 },
      ])
    );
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
          can_approve_clearances: who === "approver",
          can_view_genetics: who === "viewer",
          can_manage_registry: who === "registrar",
        })
        .returning({ id: members.id });
      contactId[who] = contact.id;
      memberId[who] = member.id;
    }
  }, 120_000);

  beforeEach(async () => {
    env.CERTIFICATES_BUCKET = createFakeBucket();
    await clearDna();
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

  const DOG_ROUTES: [string, string][] = [
    ["GET", ""],
    ["POST", "/dna"],
    ["PATCH", "/consent"],
    ["GET", "/original"],
    ["DELETE", ""],
  ];

  describe("access", () => {
    const reply = async (res: Response) => ({
      status: res.status,
      body: await res.text(),
      cache: res.headers.get("Cache-Control"),
    });

    async function request(method: string, dogId: string, suffix: string, who: Who, junk = false) {
      const path = `/api/genetics/dogs/${dogId}${suffix}`;
      if (junk) {
        return call(method, path, who, method === "GET" ? undefined : "{not a body", {
          "Content-Type": method === "POST" ? "multipart/form-data; boundary=x" : "application/json",
        });
      }
      if (method === "POST") {
        return call(method, path, who, await form(partsOf(syntheticDog({ seed: 2, markers: SMALL }))));
      }
      if (method === "PATCH") {
        return call(method, path, who, JSON.stringify({ researchConsent: true }), {
          "Content-Type": "application/json",
        });
      }
      return call(method, path, who);
    }

    it("answers a stranger and a clearance approver as it does for an unknown dog", async () => {
      const withDna = await newDog();
      await uploadOk(withDna, syntheticDog({ seed: 1, markers: SMALL }));
      const without = await newDog();
      const unowned = await newDog(null);
      const [foreign] = await db
        .insert(dogs)
        .values({ club_id: otherClubId, registered_name: "Synthetic Elsewhere", status: "approved" })
        .returning({ id: dogs.id });
      const before = await genotypeRow(withDna);
      // The club setting that opens unowned dogs elsewhere must not open them here.
      await db
        .update(clubs)
        .set({ settings: { allow_clearance_for_unowned_dogs: true } })
        .where(eq(clubs.id, clubId));

      for (const [method, suffix] of DOG_ROUTES) {
        for (const who of ["stranger", "approver"] as const) {
          for (const junk of [false, true]) {
            const unknown = await reply(await request(method, randomUUID(), suffix, who, junk));
            expect(unknown.status).toBe(404);
            expect(unknown.cache).toBe("private, no-store");
            for (const id of [withDna, without, unowned, foreign.id, "not-a-uuid"]) {
              expect(await reply(await request(method, id, suffix, who, junk))).toEqual(unknown);
            }
          }
        }
      }
      expect(await genotypeRow(withDna)).toEqual(before);
      expect(env.CERTIFICATES_BUCKET.keys()).toHaveLength(1);
    });

    it("treats another club's dog as unknown, even for an admin", async () => {
      const [foreign] = await db
        .insert(dogs)
        .values({ club_id: otherClubId, registered_name: "Synthetic Elsewhere", status: "approved" })
        .returning({ id: dogs.id });
      for (const [method, suffix] of DOG_ROUTES) {
        expect((await request(method, foreign.id, suffix, "admin")).status).toBe(404);
      }
    });

    it("lets a permission holder look and nothing else", async () => {
      const dogId = await newDog();
      await uploadOk(dogId, syntheticDog({ seed: 1, markers: SMALL }));
      const expected = { "GET ": 200, "POST /dna": 404, "PATCH /consent": 404, "GET /original": 404, "DELETE ": 404 };
      for (const [method, suffix] of DOG_ROUTES) {
        const res = await request(method, dogId, suffix, "viewer");
        expect(res.status).toBe(expected[`${method} ${suffix}` as keyof typeof expected]);
      }
      const body = (await (await call("GET", `/api/genetics/dogs/${dogId}`, "viewer")).json()) as object;
      expect(body).toMatchObject({ hasDna: true, canManage: false });
      expect(await genotypeRow(dogId)).toBeDefined();
    });

    it("moves access with the dog when the owner changes", async () => {
      const dogId = await newDog();
      await uploadOk(dogId, syntheticDog({ seed: 1, markers: SMALL }));
      await db.update(dogs).set({ owner_id: contactId.stranger }).where(eq(dogs.id, dogId));
      for (const suffix of ["", "/original"]) {
        expect((await call("GET", `/api/genetics/dogs/${dogId}${suffix}`, "owner")).status).toBe(404);
        expect((await call("GET", `/api/genetics/dogs/${dogId}${suffix}`, "stranger")).status).toBe(200);
      }
    });

    it("says whether the genetics tab applies, whether or not there is DNA", async () => {
      const dogId = await newDog();
      const flag = async (who: Who) =>
        ((await (await call("GET", `/api/dogs/${dogId}`, who)).json()) as { canViewGenetics: boolean })
          .canViewGenetics;
      const check = async () => {
        expect(await flag("owner")).toBe(true);
        expect(await flag("viewer")).toBe(true);
        expect(await flag("admin")).toBe(true);
        expect(await flag("stranger")).toBe(false);
        expect(await flag("approver")).toBe(false);
      };
      await check();
      await uploadOk(dogId, syntheticDog({ seed: 1, markers: SMALL }));
      await check();
    });

    it("sends private, no-store on refusals and unknown routes too", async () => {
      for (const res of [
        await call("GET", `/api/genetics/dogs/${randomUUID()}`),
        await call("GET", "/api/genetics/marker-lists/abc"),
        await call("GET", "/api/genetics/nothing-here", "owner"),
      ]) {
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      }
    });
  });

  describe("upload and view", () => {
    it("stores the DNA and serves its figures", async () => {
      const dogId = await newDog();
      const dna = syntheticDog({ seed: 1, markers: SMALL });
      const empty = await call("GET", `/api/genetics/dogs/${dogId}`, "owner");
      expect(await empty.json()).toEqual({
        hasDna: false,
        canManage: true,
        sampleNumber: null,
        lab: null,
        markerCount: null,
        uploadedAt: null,
        researchConsent: false,
        figures: null,
        percentiles: null,
        placement: null,
        parents: [],
      });

      const original = new TextEncoder().encode(toTped(dna));
      const list = `/api/genetics/marker-lists/${await markerListChecksum(dna.markers)}`;
      expect(await (await call("GET", list, "owner")).json()).toEqual({ known: false });
      expect(await uploadOk(dogId, dna, { original })).toEqual([]);
      const known = await call("GET", list, "owner");
      expect(await known.json()).toEqual({ known: true });
      expect(known.headers.get("Cache-Control")).toBe("private, no-store");

      const res = await call("GET", `/api/genetics/dogs/${dogId}`, "owner");
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      const body = (await res.json()) as { figures: Record<string, number>; uploadedAt: string };
      expect(body).toMatchObject({
        hasDna: true,
        canManage: true,
        sampleNumber: "S-1001",
        lab: "embark",
        markerCount: SMALL,
        researchConsent: false,
        percentiles: null,
        placement: null,
        parents: [],
      });
      expect(Date.parse(body.uploadedAt)).toBeGreaterThan(Date.now() - 60_000);
      const expected = computeFigures(dna.codes, dna.markers.chrom, dna.markers.pos);
      expect(body.figures.froh).toBeCloseTo(expected.froh, 3);
      expect(body.figures.heterozygosity).toBeCloseTo(expected.heterozygosity, 3);
      expect(body.figures.callRate).toBeCloseTo(expected.callRate, 3);

      const row = await genotypeRow(dogId);
      expect(row.original_hash).toBe(await sha256(original));
      expect(row.genotype_hash).toBe(await sha256(pack(dna.codes)));
      expect(row.original_key).toMatch(new RegExp(`^genetics/${dogId}/[0-9a-f-]{36}$`));
      expect(env.CERTIFICATES_BUCKET.keys()).toEqual([row.original_key]);
      expect(row).toMatchObject({
        uploaded_by: memberId.owner,
        consented_by: memberId.owner,
        consent_version: CONSENT_VERSION,
      });
      expect((await loadGenotype(db, dogId))?.codes).toEqual(dna.codes);
    });

    it("accepts names however the form encodes line breaks", async () => {
      const dogId = await newDog();
      const parts = partsOf(syntheticDog({ seed: 1, markers: SMALL }));
      const res = await uploadParts(dogId, parts, {
        fields: { markerNames: parts.names.replaceAll("\n", "\r\n") },
      });
      expect(res.status).toBe(201);
      const [list] = await db
        .select({ names: geneticMarkerLists.names })
        .from(geneticMarkerLists)
        .where(eq(geneticMarkerLists.checksum, await checksumOfParts(parts)));
      expect(list.names).toBe(parts.names);
    });

    it("replaces the file, leaving one row and one object", async () => {
      const dogId = await newDog();
      await uploadOk(dogId, syntheticDog({ seed: 1, markers: SMALL }));
      const first = await genotypeRow(dogId);
      await uploadOk(dogId, syntheticDog({ seed: 2, markers: SMALL }), {
        original: new TextEncoder().encode("1 second file"),
      });
      const rows = await db.select().from(dogGenotypes).where(eq(dogGenotypes.dog_id, dogId));
      expect(rows).toHaveLength(1);
      expect(rows[0].original_hash).not.toBe(first.original_hash);
      expect(rows[0].genotype_hash).not.toBe(first.genotype_hash);
      expect(env.CERTIFICATES_BUCKET.keys()).toEqual([rows[0].original_key]);
    });

    it.each<[string, Record<string, string | null>]>([
      ["missing", { consent: null }],
      ["not true", { consent: "yes" }],
      ["for old wording", { consentVersion: "2000-01" }],
    ])("refuses an upload with consent %s", async (_, fields) => {
      const dogId = await newDog();
      const res = await upload(dogId, syntheticDog({ seed: 1, markers: SMALL }), { fields });
      expect(res.status).toBe(422);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      await expectNothingStored(dogId);
    });

    it("refuses a file with 15% of markers unreadable", async () => {
      const dogId = await newDog();
      const parts = partsOf(syntheticDog({ seed: 1, markers: SMALL }));
      for (let i = 0; i < parts.codes.length; i++) if (i % 20 < 3) parts.codes[i] = 0;
      const res = await uploadParts(dogId, parts);
      expect(res.status).toBe(422);
      expect(((await res.json()) as { error: { message: string } }).error.message).toBe(
        "Too many markers in this file could not be read. Ask your lab about the sample."
      );
      await expectNothingStored(dogId);
    });

    it("refuses a file whose core markers are unreadable", async () => {
      const small = syntheticDog({ seed: 1, markers: SMALL });
      await uploadOk(await newDog(), small);
      const core = new Set(small.markers.names);
      const dogId = await newDog();
      // 1,200 unreadable markers, all on the core: 9% of the file, over 11% of the core.
      const parts = partsOf(syntheticDog({ seed: 3, markers: LARGE }));
      const names = parts.names.split("\n");
      for (let i = 0, left = 1200; left > 0; i++) {
        if (core.has(names[i]) && parts.codes[i]) {
          parts.codes[i] = 0;
          left--;
        }
      }
      expect((await uploadParts(dogId, parts)).status).toBe(422);
      expect(await genotypeRow(dogId)).toBeUndefined();
      expect(await storedLists()).toHaveLength(1);
      expect(env.CERTIFICATES_BUCKET.keys()).toHaveLength(1);
    });

    const edit = (change: (m: MarkerList) => void): Parts => {
      const dna = syntheticDog({ seed: 1, markers: SMALL });
      change(dna.markers);
      return partsOf(dna);
    };
    const good = () => partsOf(syntheticDog({ seed: 1, markers: SMALL }));
    const rename = (to: string) => edit((m) => (m.names[5] = to));
    const badInput: [string, () => [Parts, Record<string, string | Blob | null>?]][] = [
      [
        "genotypes one byte short",
        () => [good(), { genotypes: blob(pack(good().codes).subarray(1)) }],
      ],
      ["a wrong marker checksum", () => [good(), { markerListChecksum: "0".repeat(64) }]],
      ["an unknown list not supplied", () => [good(), { chromPos: null, markerNames: null }]],
      ["a name too few", () => [{ ...good(), names: good().names.replace("\n", "") }]],
      ["a name too many", () => [{ ...good(), names: `${good().names}\nextra` }]],
      ["a trailing newline", () => [{ ...good(), names: `${good().names}\n` }]],
      ["an empty name", () => [rename("")]],
      ["a name over 100 characters", () => [rename("n".repeat(101))]],
      ["a carriage return in a name", () => [rename("a\rb")]],
      ["chrom_pos a byte too long", () => [{ ...good(), chromPos: new Uint8Array([...good().chromPos, 0]) }]],
      [
        "markers out of order",
        () => [edit((m) => ([m.pos[0], m.pos[1]] = [m.pos[1], m.pos[0]]))],
      ],
      ["two markers in one place", () => [edit((m) => (m.pos[1] = m.pos[0]))]],
      ["chromosome 0", () => [edit((m) => (m.chrom[0] = 0))]],
      ["chromosome 43", () => [edit((m) => (m.chrom[m.chrom.length - 1] = 43))]],
      ["no chromosome 38", () => [edit((m) => m.chrom.forEach((c, i) => c === 38 && (m.chrom[i] = 37)))]],
      ["genotype code 14", () => [{ ...good(), codes: good().codes.map((c, i) => (i === 7 ? 14 : c)) }]],
      ["genotype code 15", () => [{ ...good(), codes: good().codes.map((c, i) => (i === 8 ? 15 : c)) }]],
      ["fewer than 10,000 markers", () => [partsOf(syntheticDog({ seed: 1, markers: 9_999 }))]],
      ["a line break in the sample number", () => [good(), { sampleNumber: "a\r\nb" }]],
      ["a long sample number", () => [good(), { sampleNumber: "s".repeat(101) }]],
      ["no original", () => [good(), { original: null }]],
      ["an original over 10 MB", () => [good(), { original: blob(new Uint8Array(10 * 1024 * 1024 + 1)) }]],
    ];

    it.each(badInput)("refuses %s", async (_, make) => {
      const dogId = await newDog();
      const [parts, fields] = make();
      const res = await uploadParts(dogId, parts, { fields, withList: true });
      expect(res.status).toBe(400);
      await expectNothingStored(dogId);
    });

    /** A well-formed list of `count` markers in order on chromosomes 1 to 38. */
    function longList(count: number): Parts {
      const each = Math.ceil(count / 38);
      const chrom = Uint8Array.from({ length: count }, (_, i) => 1 + Math.floor(i / each));
      const pos = Uint32Array.from({ length: count }, (_, i) => i + 1);
      const names = Array.from({ length: count }, (_, i) => `m${i}`);
      const chromPos = encodeChromPos({ chrom, pos, names });
      return { chromPos, names: names.join("\n"), codes: new Uint8Array(count).fill(1) };
    }

    it("refuses more than 300,000 markers", async () => {
      const dogId = await newDog();
      const res = await uploadParts(dogId, longList(300_001));
      expect(res.status).toBe(400);
      await expectNothingStored(dogId);
    });

    const MB = 1024 * 1024;
    const refusedAsTooLarge = async (res: Response) => {
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { message: string } }).error.message).toBe(
        "Upload too large"
      );
    };

    it.each<[string, Record<string, string>]>([
      ["no", {}],
      ["a false", { "Content-Length": "100" }],
    ])("refuses a request over 16 MB that has %s Content-Length", async (_, headers) => {
      const dogId = await newDog();
      const data = await form(partsOf(syntheticDog({ seed: 1, markers: SMALL })), {
        original: new Uint8Array(9 * MB),
        fields: { padding: blob(new Uint8Array(8 * MB)) },
      });
      const path = `/api/genetics/dogs/${dogId}/dna`;
      await refusedAsTooLarge(await call("POST", path, "owner", data, headers));
      await expectNothingStored(dogId);
    });

    it("stops reading a request at the limit", async () => {
      const dogId = await newDog();
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= 64 * MB) return controller.close();
          sent += MB;
          controller.enqueue(new Uint8Array(MB));
        },
      });
      const request = new Request(`http://localhost/api/genetics/dogs/${dogId}/dna`, {
        method: "POST",
        body,
        duplex: "half",
        headers: {
          Authorization: `Bearer ${token(user("owner"))}`,
          "Content-Type": "multipart/form-data; boundary=x",
        },
      } as RequestInit);
      await refusedAsTooLarge(await worker.fetch(request, env as never));
      expect(sent).toBeLessThan(20 * MB);
    });

    it("refuses a body that is not a form", async () => {
      const dogId = await newDog();
      const res = await call("POST", `/api/genetics/dogs/${dogId}/dna`, "owner", "junk", {
        "Content-Type": "multipart/form-data; boundary=x",
      });
      expect(res.status).toBe(400);
    });

    it("refuses markers that do not match the club's files", async () => {
      await uploadOk(await newDog(), syntheticDog({ seed: 1, markers: SMALL }));
      const dogId = await newDog();
      // Every position moved: the same size of list, sharing no marker.
      const parts = edit((m) => m.pos.forEach((p, i) => (m.pos[i] = p + 1)));
      const res = await uploadParts(dogId, parts);
      expect(res.status).toBe(422);
      expect(((await res.json()) as { error: { message: string } }).error.message).toBe(
        "This file's markers don't match the DNA files this club already has. Contact the club."
      );
      expect(await genotypeRow(dogId)).toBeUndefined();
      expect(await storedLists()).toHaveLength(1);
      expect(env.CERTIFICATES_BUCKET.keys()).toHaveLength(1);
    });

    it("refuses a list under a quarter the size of the club's", async () => {
      await uploadOk(await newDog(), syntheticDog({ seed: 1, markers: 44_000 }));
      const dogId = await newDog();
      // Every one of its markers is on the club's list.
      const res = await upload(dogId, syntheticDog({ seed: 2, markers: 10_999 }));
      expect(res.status).toBe(422);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("MARKER_MISMATCH");
      expect(await genotypeRow(dogId)).toBeUndefined();
      expect(await storedLists()).toHaveLength(1);
      expect((await upload(dogId, syntheticDog({ seed: 2, markers: 11_000 }))).status).toBe(201);
    });

    // The two chips in use hold 82,434 and 229,921 markers: the same proportion here.
    it.each([
      ["small chip after the large", 29_300, 10_500],
      ["large chip after the small", 10_500, 29_300],
    ])("accepts the %s", async (_, first, second) => {
      await uploadOk(await newDog(), syntheticDog({ seed: 1, markers: first }));
      await uploadOk(await newDog(), syntheticDog({ seed: 2, markers: second }));
    });

    it("survives two uploads at once for one dog", async () => {
      const dogId = await newDog();
      const dna = syntheticDog({ seed: 1, markers: SMALL });
      const forms = [await form(partsOf(dna)), await form(partsOf(dna))];
      const results = await Promise.all(
        forms.map((f) => call("POST", `/api/genetics/dogs/${dogId}/dna`, "owner", f))
      );
      expect(results.map((r) => r.status)).toEqual([201, 201]);
      expect(env.CERTIFICATES_BUCKET.keys()).toEqual([(await genotypeRow(dogId)).original_key]);
      expect(await storedLists()).toHaveLength(1);
    });

    it("survives two dogs bringing the same new list at once", async () => {
      const ids = [await newDog(), await newDog()];
      const forms = [
        await form(partsOf(syntheticDog({ seed: 1, markers: SMALL }))),
        await form(partsOf(syntheticDog({ seed: 2, markers: SMALL }))),
      ];
      const results = await Promise.all(
        ids.map((id, i) => call("POST", `/api/genetics/dogs/${id}/dna`, "owner", forms[i]))
      );
      expect(results.map((r) => r.status)).toEqual([201, 201]);
      expect(await storedLists()).toHaveLength(1);
      expect(env.CERTIFICATES_BUCKET.keys()).toHaveLength(2);
    });

    it("leaves no object behind when the rows cannot be written", async () => {
      const dogId = await newDog();
      const name = `fail_${nonce}`;
      await db.execute(
        sql.raw(`create function ${name}() returns trigger language plpgsql as
          $$ begin if new.dog_id = '${dogId}' then raise exception 'forced'; end if; return new; end $$`)
      );
      try {
        await db.execute(
          sql.raw(`create trigger ${name} before insert on dog_genetic_results
            for each row execute function ${name}()`)
        );
        const res = await upload(dogId, syntheticDog({ seed: 1, markers: SMALL }));
        expect(res.status).toBe(500);
        await expectNothingStored(dogId);
      } finally {
        await db.execute(sql.raw(`drop function ${name}() cascade`));
      }
    });
  });

  describe("after an upload is committed", () => {
    it("removes every other file stored for the dog, and no other dog's", async () => {
      const dogId = await newDog();
      const other = `genetics/${randomUUID()}/kept`;
      await env.CERTIFICATES_BUCKET.put(other, "x");
      // More than a page of leftovers.
      for (const name of ["a", "b", "c"]) {
        await env.CERTIFICATES_BUCKET.put(`genetics/${dogId}/${name}`, "x");
      }
      await uploadOk(dogId, syntheticDog({ seed: 1, markers: SMALL }));
      const { original_key } = await genotypeRow(dogId);
      expect(env.CERTIFICATES_BUCKET.keys()).toEqual([original_key, other].sort());
    });

    it("reports success even if old files cannot be removed", async () => {
      const dogId = await newDog();
      env.CERTIFICATES_BUCKET.list = async () => {
        throw new Error("storage down");
      };
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      await uploadOk(dogId, syntheticDog({ seed: 1, markers: SMALL }));
      expect(log).toHaveBeenCalledWith(expect.stringContaining(dogId), expect.any(Error));
      log.mockRestore();
    });

    it("reports success even if the duplicate check fails", async () => {
      const dogId = await newDog();
      const checked = await checkUpload(
        db,
        await form(partsOf(syntheticDog({ seed: 1, markers: SMALL }))),
        dogId
      );
      // Only the reads made outside the transaction fail.
      const broken = {
        transaction: db.transaction.bind(db),
        select: () => {
          throw new Error("database down");
        },
      };
      const auth = { isAdmin: false, contactId: contactId.owner, memberId: memberId.owner, flags: {} };
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      await expect(
        storeUpload({ env, db: broken, auth, clubId, dogId } as never, checked)
      ).resolves.toEqual([]);
      log.mockRestore();
      expect(await genotypeRow(dogId)).toBeDefined();
    });

    it("keeps the old file and row when a replacement fails", async () => {
      const dogId = await newDog();
      await uploadOk(dogId, syntheticDog({ seed: 1, markers: SMALL }));
      const row = await genotypeRow(dogId);
      const result = await resultRow(dogId);
      const name = `fail_${nonce}`;
      await db.execute(
        sql.raw(`create function ${name}() returns trigger language plpgsql as
          $$ begin if new.dog_id = '${dogId}' then raise exception 'forced'; end if; return new; end $$`)
      );
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await db.execute(
          sql.raw(`create trigger ${name} before insert on dog_genetic_results
            for each row execute function ${name}()`)
        );
        const res = await upload(dogId, syntheticDog({ seed: 2, markers: SMALL }));
        expect(res.status).toBe(500);
      } finally {
        log.mockRestore();
        await db.execute(sql.raw(`drop function ${name}() cascade`));
      }
      expect(await genotypeRow(dogId)).toEqual(row);
      expect(await resultRow(dogId)).toEqual(result);
      expect(env.CERTIFICATES_BUCKET.keys()).toEqual([row.original_key]);
    });
  });

  /**
   * Starts a request while the dog is locked, makes a change once the request is
   * waiting for the lock, and commits. Code that reads before locking, or does
   * not lock, acts on what is no longer true.
   */
  async function whileLocked(
    dogId: string,
    request: () => Promise<Response>,
    change: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<unknown>
  ): Promise<Response> {
    let response!: Promise<Response>;
    await db.transaction(async (tx) => {
      await tx.select({ id: dogs.id }).from(dogs).where(eq(dogs.id, dogId)).for("update");
      let settled = false;
      response = request().finally(() => (settled = true));
      for (let i = 0; i < 200 && !settled; i++) {
        await tx.execute(sql`select pg_stat_clear_snapshot()`);
        const blocked = await tx.execute(
          sql`select 1 from pg_stat_activity where pg_backend_pid() = any(pg_blocking_pids(pid))`
        );
        if (blocked.length) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await change(tx);
    });
    return response;
  }

  /** DNA rows for a dog, as an upload would leave them, written on a transaction. */
  async function dnaFrom(donorId: string) {
    const { id: _, ...row } = await genotypeRow(donorId);
    return (dogId: string) => (tx: Parameters<Parameters<typeof whileLocked>[2]>[0]) =>
      tx.insert(dogGenotypes).values({ ...row, dog_id: dogId });
  }

  /**
   * Holds `lock`, starts `request`, and once it is waiting reports whether `probe`
   * can still be locked without waiting.
   */
  async function whileHolding(lock: SQL, request: () => Promise<Response>, probe: SQL) {
    const other = postgres(TEST_DATABASE_URL, { max: 1 });
    const holder = drizzle(other);
    let pending!: Promise<Response>;
    let free = false;
    await holder
      .transaction(async (tx) => {
        await tx.execute(lock);
        const [{ pid }] = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        pending = request();
        // Waiting on this transaction, not on whatever another test file holds.
        await vi.waitFor(async () => {
          const blocked = await db.execute(
            sql`SELECT 1 FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`
          );
          expect(blocked.length).toBeGreaterThan(0);
        });
        free = await tx.execute(probe).then(
          () => true,
          () => false
        );
        tx.rollback();
      })
      .catch(() => {});
    await pending;
    await other.end();
    return free;
  }

  describe("making yourself the owner", () => {
    const REFUSAL = "Only an admin can assign this dog to you.";

    async function dogWithDna(values: Partial<typeof dogs.$inferInsert> = {}) {
      const dogId = await newDog("owner", values);
      await uploadOk(dogId, syntheticDog({ seed: 1, markers: SMALL }));
      return dogId;
    }
    const ownerOf = async (dogId: string) =>
      (await db.select({ id: dogs.owner_id }).from(dogs).where(eq(dogs.id, dogId)))[0].id;
    const json = (method: string, path: string, who: Who, body: object) =>
      call(method, path, who, JSON.stringify(body), { "Content-Type": "application/json" });
    const message = async (res: Response) =>
      ((await res.json()) as { error: { message: string } }).error.message;

    const patches: [string, Who, (id: string) => string, () => Partial<typeof dogs.$inferInsert>][] = [
      [
        "a pending dog's submitter",
        "stranger",
        (id) => `/api/dogs/${id}`,
        () => ({ status: "pending", submitted_by: memberId.stranger }),
      ],
      ["a registry manager", "registrar", (id) => `/api/admin/dogs/${id}`, () => ({})],
    ];

    describe.each(patches)("by %s", (_, who, path, values) => {
      const assign = (dogId: string, to: string, as: Who = who) =>
        json("PATCH", path(dogId), as, { owner_id: to });

      it("is refused when the dog has DNA", async () => {
        const dogId = await dogWithDna(values());
        for (const spelling of [contactId[who], contactId[who].toUpperCase()]) {
          const res = await assign(dogId, spelling);
          expect(res.status).toBe(403);
          expect(await message(res)).toBe(REFUSAL);
        }
        expect(await ownerOf(dogId)).toBe(contactId.owner);
        expect((await call("GET", `/api/genetics/dogs/${dogId}`, who)).status).toBe(404);
      });

      it("is allowed without DNA, and to someone else with it", async () => {
        const plain = await newDog("owner", values());
        expect((await assign(plain, contactId[who])).status).toBe(200);
        expect(await ownerOf(plain)).toBe(contactId[who]);

        const dogId = await dogWithDna(values());
        expect((await assign(dogId, contactId.approver)).status).toBe(200);
        expect(await ownerOf(dogId)).toBe(contactId.approver);
      });

      it("sees an upload that lands while it is changing the owner", async () => {
        const dna = await dnaFrom(await dogWithDna());
        const dogId = await newDog("owner", values());
        const res = await whileLocked(dogId, () => assign(dogId, contactId[who]), dna(dogId));
        expect(res.status).toBe(403);
        expect(await ownerOf(dogId)).toBe(contactId.owner);
      });
    });

    it("is allowed to an admin", async () => {
      const dogId = await dogWithDna();
      const res = await json("PATCH", `/api/admin/dogs/${dogId}`, "admin", { owner_id: contactId.admin });
      expect(res.status).toBe(200);
      expect(await ownerOf(dogId)).toBe(contactId.admin);
    });

    async function transfer(dogId: string, to: Who, approver: Who = "approver") {
      const asked = await json("POST", `/api/dogs/${dogId}/transfer`, "approver", {
        new_owner_id: contactId[to],
      });
      expect(asked.status).toBe(201);
      const { id } = ((await asked.json()) as { transfer: { id: string } }).transfer;
      const approve = () => call("POST", `/api/admin/transfers/${id}/approve`, approver);
      const status = async () =>
        (await db.select().from(dogOwnershipTransfers).where(eq(dogOwnershipTransfers.id, id)))[0]
          .status;
      return { approve, status };
    }

    it("by transfer is refused when the dog has DNA", async () => {
      const dogId = await dogWithDna();
      const { approve, status } = await transfer(dogId, "approver");
      const res = await approve();
      expect(res.status).toBe(403);
      expect(await message(res)).toBe(REFUSAL);
      expect(await status()).toBe("pending");
      expect(await ownerOf(dogId)).toBe(contactId.owner);
    });

    it.each<[string, Who, Who, boolean]>([
      ["to someone else", "stranger", "approver", true],
      ["of a dog without DNA", "approver", "approver", false],
      ["approved by an admin for themselves", "admin", "admin", true],
    ])("leaves a transfer %s as it was", async (_, to, approver, hasDna) => {
      const dogId = hasDna ? await dogWithDna() : await newDog();
      const { approve, status } = await transfer(dogId, to, approver);
      expect((await approve()).status).toBe(200);
      expect(await status()).toBe("approved");
      expect(await ownerOf(dogId)).toBe(contactId[to]);
    });

    it("by transfer sees an upload that lands during approval", async () => {
      const dna = await dnaFrom(await dogWithDna());
      const dogId = await newDog();
      const { approve } = await transfer(dogId, "approver");
      expect((await whileLocked(dogId, approve, dna(dogId))).status).toBe(403);
      expect(await ownerOf(dogId)).toBe(contactId.owner);
    });

    it("by transfer takes the dog's lock before the transfer's", async () => {
      const dogId = await dogWithDna();
      const { approve } = await transfer(dogId, "stranger");
      const transferFree = await whileHolding(
        sql`SELECT 1 FROM dogs WHERE id = ${dogId} FOR UPDATE`,
        approve,
        sql`SELECT 1 FROM dog_ownership_transfers WHERE dog_id = ${dogId} FOR UPDATE NOWAIT`
      );
      expect(transferFree).toBe(true);
    });
  });

  describe("warnings", () => {
    const dna = () => syntheticDog({ seed: 1, markers: SMALL, sex: "male" });

    it("warns of a duplicate without saying whose", async () => {
      await uploadOk(await newDog(), dna());
      const res = await upload(await newDog("stranger"), dna(), { as: "stranger" });
      expect(res.status).toBe(201);
      const text = await res.text();
      const { warnings } = JSON.parse(text) as { warnings: object[] };
      expect(warnings).toEqual([{ code: "DUPLICATE", message: expect.any(String) }]);
      expect(text).not.toContain("Synthetic");
      expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    });

    it("names the other dog for someone who may see it", async () => {
      await uploadOk(await newDog("owner", { registered_name: "Synthetic First" }), dna());
      const warnings = await uploadOk(await newDog("stranger"), dna(), { as: "admin" });
      expect(warnings).toEqual([
        { code: "DUPLICATE", message: expect.any(String), dogName: "Synthetic First" },
      ]);
    });

    const warningLogs = (dogId: string) =>
      db
        .select({ changes: dogAuditLogs.changes, member: dogAuditLogs.member_id })
        .from(dogAuditLogs)
        .where(and(eq(dogAuditLogs.dog_id, dogId), eq(dogAuditLogs.action, "dna_warning")));

    it("records the codes, and nothing about the other dog, in the audit log", async () => {
      const first = await newDog("owner", { registered_name: "Synthetic First" });
      await uploadOk(first, dna());
      expect(await warningLogs(first)).toEqual([]);
      const second = await newDog("stranger", { sex: "female" });
      await uploadOk(second, dna(), { as: "admin" });

      const logs = await warningLogs(second);
      expect(logs).toEqual([
        {
          member: memberId.admin,
          changes: ["DUPLICATE", "SEX_MISMATCH"].map((code) => ({
            field: "dna_warning",
            old: null,
            new: code,
          })),
        },
      ]);
      const actions = async (who: Who) =>
        (
          (await (await call("GET", `/api/admin/dogs/${second}/audit-log`, who)).json()) as {
            data: { action: string }[];
          }
        ).data.map((entry) => entry.action);
      expect(await actions("admin")).toContain("dna_warning");
      expect(await actions("registrar")).not.toContain("dna_warning");
    });

    it("keeps the upload when the warning cannot be recorded", async () => {
      const dogId = await newDog("owner", { sex: "female" });
      const name = `fail_warning_${nonce}`;
      await db.execute(
        sql.raw(`create function ${name}() returns trigger language plpgsql as
          $$ begin raise exception 'forced'; end $$`)
      );
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await db.execute(
          sql.raw(`create trigger ${name} before insert on dog_audit_logs for each row
            when (new.dog_id = '${dogId}' and new.action = 'dna_warning') execute function ${name}()`)
        );
        expect((await uploadOk(dogId, dna())).map((w) => w.code)).toEqual(["SEX_MISMATCH"]);
        expect(log).toHaveBeenCalled();
      } finally {
        log.mockRestore();
        await db.execute(sql.raw(`drop function ${name}() cascade`));
      }
      expect(await genotypeRow(dogId)).toBeDefined();
    });

    it("cannot be used to probe another dog's genotypes", async () => {
      await uploadOk(await newDog(), dna());
      // The same dog, with nearly every fingerprint marker blanked: 512 spread
      // over the autosomes, so the file still reads well overall.
      const base = dna();
      const parts = partsOf(base);
      const autosomal = [...base.markers.chrom.keys()].filter((i) => base.markers.chrom[i] <= 38);
      for (let k = 8; k < 512; k++) parts.codes[autosomal[Math.floor((k * autosomal.length) / 512)]] = 0;
      const res = await uploadParts(await newDog("stranger"), parts, { as: "stranger" });
      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({ warnings: [] });
    });

    it.each([
      ["small then large", SMALL, LARGE],
      ["large then small", LARGE, SMALL],
    ])("finds the same dog across chip versions, %s", async (_, first, second) => {
      await uploadOk(await newDog(), syntheticDog({ seed: 1, markers: first }));
      const warnings = await uploadOk(
        await newDog("stranger"),
        syntheticDog({ seed: 1, markers: second }),
        { as: "stranger" }
      );
      expect(warnings.map((w) => w.code)).toEqual(["DUPLICATE"]);
    });

    it("does not warn for a different dog, or for a dog in another club", async () => {
      const [foreign] = await db
        .insert(dogs)
        .values({ club_id: otherClubId, registered_name: "Synthetic Elsewhere" })
        .returning({ id: dogs.id });
      const first = await newDog();
      await uploadOk(first, dna());
      await db.update(dogGenotypes).set({ dog_id: foreign.id }).where(eq(dogGenotypes.dog_id, first));
      expect(await uploadOk(await newDog(), dna())).toEqual([]);
      expect(await uploadOk(await newDog(), syntheticDog({ seed: 9, markers: SMALL, sex: "male" }))).toEqual([]);
    });

    it("warns when the DNA's sex differs from the registry", async () => {
      const female = await newDog("owner", { sex: "female" });
      expect((await uploadOk(female, dna())).map((w) => w.code)).toEqual(["SEX_MISMATCH"]);
      expect(await genotypeRow(female)).toBeDefined();
      await clearDna();
      expect(await uploadOk(await newDog("owner", { sex: "male" }), dna())).toEqual([]);
      await clearDna();
      expect(await uploadOk(await newDog("owner", { sex: null }), dna())).toEqual([]);
    });
  });

  describe("the core marker list", () => {
    it("moves earlier dogs to a smaller list when one arrives", async () => {
      const big = syntheticDog({ seed: 1, markers: LARGE });
      const bigId = await newDog();
      await uploadOk(bigId, big);
      const before = await genotypeRow(bigId);
      const beforeFigures = await resultRow(bigId);

      const small = syntheticDog({ seed: 2, markers: SMALL });
      const smallId = await newDog();
      await uploadOk(smallId, small);

      const core = await getCoreList(db);
      const after = await genotypeRow(bigId);
      expect(core?.chrom).toEqual(small.markers.chrom);
      expect(core?.pos).toEqual(small.markers.pos);
      expect(after.core_list_id).toBe(core?.id);
      expect((await genotypeRow(smallId)).core_list_id).toBe(core?.id);
      expect(after.genotypes).toEqual(before.genotypes);
      expect(after.marker_list_id).toBe(before.marker_list_id);
      expect(after.core_genotypes).toEqual(
        pack(syntheticDog({ seed: 1, markers: SMALL }).codes)
      );
      const expected = computeFigures(
        syntheticDog({ seed: 1, markers: SMALL }).codes,
        small.markers.chrom,
        small.markers.pos
      );
      const figures = await resultRow(bigId);
      expect(figures.froh).toBeCloseTo(expected.froh, 5);
      expect(figures.heterozygosity).toBeCloseTo(expected.heterozygosity, 5);
      expect(figures.heterozygosity).not.toBe(beforeFigures.heterozygosity);
    });

    /** Two large-chip dogs still on their own list after a smaller one has arrived. */
    async function outdated() {
      const ids = [await newDog(), await newDog()];
      await uploadOk(ids[0], syntheticDog({ seed: 1, markers: LARGE }));
      await uploadOk(ids[1], syntheticDog({ seed: 2, markers: LARGE }));
      const smallId = await newDog();
      await uploadOk(smallId, syntheticDog({ seed: 3, markers: SMALL }));
      const core = (await genotypeRow(smallId)).marker_list_id;
      await db
        .update(dogGenotypes)
        .set({ core_list_id: sql`${dogGenotypes.marker_list_id}` })
        .where(inArray(dogGenotypes.dog_id, ids));
      const moved = async () =>
        (await Promise.all(ids.map(genotypeRow))).filter((r) => r.core_list_id === core).length;
      return { ids, moved };
    }

    it("is rebuilt a few dogs at a time", async () => {
      const { moved } = await outdated();
      expect(await rebuildCore(db, clubId, { limit: 1 })).toBe(1);
      expect(await moved()).toBe(1);
      expect(await rebuildCore(db, clubId, { limit: 10 })).toBe(1);
      expect(await moved()).toBe(2);
      expect(await rebuildCore(db, clubId, { limit: 10 })).toBe(0);
    });

    it("is not starved by a dog that always fails", async () => {
      const { ids } = await outdated();
      // A list whose positions cannot be decoded: rebuilding its dog always throws.
      const checksum = `junk-${nonce}`;
      checksums.add(checksum);
      const [junk] = await db
        .insert(geneticMarkerLists)
        .values({ lab: "embark", checksum, marker_count: 999_999, chrom_pos: new Uint8Array(7), names: "" })
        .returning({ id: geneticMarkerLists.id });
      await db
        .update(dogGenotypes)
        .set({ marker_list_id: junk.id, updated_at: new Date(0) })
        .where(eq(dogGenotypes.dog_id, ids[0]));
      // Written last, so an unordered query would keep meeting the failing dog first.
      await db
        .update(dogGenotypes)
        .set({ updated_at: new Date() })
        .where(eq(dogGenotypes.dog_id, ids[1]));

      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      let rebuilt = 0;
      for (let run = 0; run < 2; run++) rebuilt += await rebuildCore(db, clubId, { limit: 1 });
      log.mockRestore();
      expect(rebuilt).toBe(1);
      expect((await genotypeRow(ids[1])).core_list_id).not.toBe(
        (await genotypeRow(ids[1])).marker_list_id
      );
    });

    const removeDna = async (dogId: string) =>
      expect((await call("DELETE", `/api/genetics/dogs/${dogId}`, "owner")).status).toBe(204);

    /** A list with every `every`th marker moved, so it shares only the rest. */
    function altered(markers: number, every: number): Parts {
      const dna = syntheticDog({ seed: 5, markers });
      dna.markers.pos.forEach((p, i) => i % every === 0 && (dna.markers.pos[i] = p + 1));
      return partsOf(dna);
    }

    it("heals when the DNA behind a bad smaller list is deleted", async () => {
      const ids = [await newDog(), await newDog()];
      await uploadOk(ids[0], syntheticDog({ seed: 1, markers: LARGE }));
      await uploadOk(ids[1], syntheticDog({ seed: 2, markers: LARGE }));
      const figures = () => Promise.all(ids.map(resultRow));
      const before = await figures();

      const badId = await newDog();
      expect((await uploadParts(badId, altered(10_000, 12))).status).toBe(201);
      expect(await figures()).not.toEqual(before);

      await removeDna(badId);
      expect(await rebuildCore(db, clubId, { limit: 10 })).toBe(2);
      expect(await figures()).toEqual(before);
      for (const id of ids) {
        const row = await genotypeRow(id);
        expect(row.core_list_id).toBe(row.marker_list_id);
        expect(row.core_genotypes).toEqual(row.genotypes);
      }
      expect(await uploadOk(await newDog(), syntheticDog({ seed: 3, markers: 11_000 }))).toEqual([]);
    });

    it("lets honest files in again once a bad first list is unused", async () => {
      const bad = altered(SMALL, 1);
      const badId = await newDog();
      expect((await uploadParts(badId, bad)).status).toBe(201);
      const honest = syntheticDog({ seed: 1, markers: LARGE });
      const honestId = await newDog();
      expect((await upload(honestId, honest)).status).toBe(422);
      await removeDna(badId);
      await uploadOk(honestId, honest);

      // The server still knows the bad list, and checks it as it would a new one.
      const again = await newDog();
      expect((await uploadParts(again, bad)).status).toBe(422);
      expect(await genotypeRow(again)).toBeUndefined();
    });

    it("accepts a list other dogs are on, whatever the core is now", async () => {
      const firstId = await newDog();
      await uploadOk(firstId, syntheticDog({ seed: 1, markers: LARGE }));
      const { id: _, ...first } = await genotypeRow(firstId);
      // A smaller list sharing nothing, accepted while no other DNA was on file.
      await db.delete(dogGenotypes).where(eq(dogGenotypes.dog_id, firstId));
      expect((await uploadParts(await newDog(), altered(SMALL, 1))).status).toBe(201);
      await db.insert(dogGenotypes).values(first);

      const res = await upload(await newDog(), syntheticDog({ seed: 2, markers: LARGE }));
      // Its markers no longer match the core, so too few can be read on it.
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("LOW_CALL_RATE");
    });

    it("lets a known but unused list become the core again", async () => {
      const small = syntheticDog({ seed: 2, markers: SMALL });
      const smallId = await newDog();
      await uploadOk(smallId, small);
      await removeDna(smallId);
      const bigId = await newDog();
      await uploadOk(bigId, syntheticDog({ seed: 1, markers: LARGE }));
      expect((await getCoreList(db))?.chrom).toHaveLength(LARGE);

      await uploadOk(smallId, small);
      const core = await getCoreList(db);
      expect(core?.chrom).toHaveLength(SMALL);
      expect((await genotypeRow(bigId)).core_list_id).toBe(core?.id);
    });

    it("keeps the core when its only dog uploads again on the same chip", async () => {
      await uploadOk(await newDog(), syntheticDog({ seed: 1, markers: LARGE }));
      const smallId = await newDog();
      await uploadOk(smallId, syntheticDog({ seed: 2, markers: SMALL }));
      await uploadOk(smallId, syntheticDog({ seed: 3, markers: SMALL }));
      const row = await genotypeRow(smallId);
      expect(row.core_list_id).toBe(row.marker_list_id);
    });

    it("moves to the new list when the only small-chip dog gets a large-chip file", async () => {
      const bigId = await newDog();
      await uploadOk(bigId, syntheticDog({ seed: 1, markers: LARGE }));
      const smallId = await newDog();
      await uploadOk(smallId, syntheticDog({ seed: 2, markers: SMALL }));
      await uploadOk(smallId, syntheticDog({ seed: 2, markers: LARGE }));
      const row = await genotypeRow(smallId);
      expect(row.core_list_id).toBe(row.marker_list_id);
      await rebuildCore(db, clubId, { limit: 10 });
      expect((await genotypeRow(bigId)).core_list_id).toBe(row.marker_list_id);
    });

    it("is rebuilt by the hourly job even when the other job fails", async () => {
      const { moved } = await outdated();
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      let done: Promise<unknown> = Promise.resolve();
      await worker.scheduled({} as ScheduledEvent, env as never, {
        waitUntil: (work: Promise<unknown>) => (done = work),
      } as unknown as ExecutionContext);
      await done;
      expect(await moved()).toBe(2);
      expect(log).toHaveBeenCalledWith("health statistics refresh failed", expect.any(Error));
      log.mockRestore();
    });
  });

  describe("consent and download", () => {
    it("changes the research choice", async () => {
      const dogId = await newDog();
      await uploadOk(dogId, syntheticDog({ seed: 1, markers: SMALL }), {
        fields: { researchConsent: "true" },
      });
      expect((await genotypeRow(dogId)).research_consent).toBe(true);
      const patch = (body: string) =>
        call("PATCH", `/api/genetics/dogs/${dogId}/consent`, "owner", body, {
          "Content-Type": "application/json",
        });
      const res = await patch(JSON.stringify({ researchConsent: false }));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ hasDna: true, researchConsent: false });
      expect((await genotypeRow(dogId)).research_consent).toBe(false);
      expect((await patch("{junk")).status).toBe(400);
      expect((await patch(JSON.stringify({ researchConsent: "yes" }))).status).toBe(422);
    });

    it.each([
      ["S-1001", "PK zip bytes", "S-1001.zip"],
      ["S-1001", "1 marker", "S-1001.tped"],
      ['x"; filename="evil', "1 marker", null],
      ["", "1 marker", null],
    ])("downloads the original (sample %j, %j)", async (sampleNumber, content, filename) => {
      const dogId = await newDog();
      const original = new TextEncoder().encode(content);
      await uploadOk(dogId, syntheticDog({ seed: 1, markers: SMALL }), {
        original,
        fields: { sampleNumber },
      });
      const res = await call("GET", `/api/genetics/dogs/${dogId}/original`, "owner");
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      expect(res.headers.get("Content-Disposition")).toBe(
        `attachment; filename="${filename ?? `${dogId}.tped`}"`
      );
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(original);
    });

    it("answers 404 where there is no DNA", async () => {
      const dogId = await newDog();
      expect((await call("GET", `/api/genetics/dogs/${dogId}/original`, "owner")).status).toBe(404);
      expect((await call("DELETE", `/api/genetics/dogs/${dogId}`, "owner")).status).toBe(204);
    });

    it("logs what happens, and shows it only to those who may see the DNA", async () => {
      const dogId = await newDog();
      const base = `/api/genetics/dogs/${dogId}`;
      await uploadOk(dogId, syntheticDog({ seed: 1, markers: SMALL }));
      await uploadOk(dogId, syntheticDog({ seed: 2, markers: SMALL }));
      await call("GET", `${base}/original`, "owner");
      await call("GET", `${base}/original`, "admin");
      await call("PATCH", `${base}/consent`, "owner", JSON.stringify({ researchConsent: true }), {
        "Content-Type": "application/json",
      });
      await call("DELETE", base, "owner");

      const actions = async (who: Who) => {
        const res = await call("GET", `/api/admin/dogs/${dogId}/audit-log`, who);
        const { data } = (await res.json()) as { data: { action: string; member_id: string }[] };
        return data.map((row) => `${row.action} ${row.member_id}`).sort();
      };
      expect(await actions("admin")).toEqual(
        [
          `dna_upload ${memberId.owner}`,
          `dna_replace ${memberId.owner}`,
          `dna_download ${memberId.admin}`,
          `dna_consent ${memberId.owner}`,
          `dna_delete ${memberId.owner}`,
        ].sort()
      );
      // A registry manager may read audit logs but not this dog's DNA.
      expect(await actions("registrar")).toEqual([]);
      const logged = await db.select().from(dogAuditLogs).where(eq(dogAuditLogs.dog_id, dogId));
      expect(JSON.stringify(logged).length).toBeLessThan(5_000);
    });
  });

  describe("deletion", () => {
    async function twoDogs(values: Partial<typeof dogs.$inferInsert> = {}) {
      const dogId = await newDog("owner", values);
      const other = await newDog();
      await uploadOk(dogId, syntheticDog({ seed: 1, markers: SMALL }));
      await uploadOk(other, syntheticDog({ seed: 2, markers: SMALL }));
      // Objects left over from earlier replacements, enough for several list pages.
      for (let i = 0; i < 5; i++) {
        await env.CERTIFICATES_BUCKET.put(`genetics/${dogId}/old-${i}`, "x");
      }
      await db.insert(parentageChecks).values({
        dog_id: other,
        parent_id: dogId,
        role: "sire",
        dog_hash: "a",
        parent_hash: "b",
        compared: 1,
        opposite_pct: 0,
        verdict: "consistent",
      });
      return { dogId, other };
    }

    async function expectDnaGone({ dogId, other }: { dogId: string; other: string }) {
      expect(await genotypeRow(dogId)).toBeUndefined();
      expect(await resultRow(dogId)).toBeUndefined();
      const checks = await db
        .select()
        .from(parentageChecks)
        .where(or(eq(parentageChecks.dog_id, dogId), eq(parentageChecks.parent_id, dogId)));
      expect(checks).toEqual([]);
      expect(env.CERTIFICATES_BUCKET.keys()).toEqual([(await genotypeRow(other)).original_key]);
    }

    it("removes the DNA and keeps the dog", async () => {
      const ids = await twoDogs();
      const res = await call("DELETE", `/api/genetics/dogs/${ids.dogId}`, "owner");
      expect(res.status).toBe(204);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      await expectDnaGone(ids);
      expect(await db.select().from(dogs).where(eq(dogs.id, ids.dogId))).toHaveLength(1);
    });

    const routes: [string, Who, (id: string) => string, Partial<typeof dogs.$inferInsert>][] = [
      ["the submitter deleting a pending dog", "owner", (id) => `/api/dogs/${id}`, { status: "pending" }],
      ["an admin deleting the dog", "admin", (id) => `/api/admin/dogs/${id}`, {}],
    ];

    it.each(routes)("removes the files with %s", async (_, who, path, values) => {
      const ids = await twoDogs({ submitted_by: memberId.owner, ...values });
      expect((await call("DELETE", path(ids.dogId), who)).status).toBe(200);
      await expectDnaGone(ids);
      expect(await db.select().from(dogs).where(eq(dogs.id, ids.dogId))).toEqual([]);
    });

    // Postgres reads these as the same id; the file prefix must too.
    it.each(routes)("removes the files however the id is written, %s", async (_, who, path, values) => {
      for (const write of [(id: string) => id.toUpperCase(), (id: string) => id.replaceAll("-", "")]) {
        await clearDna();
        env.CERTIFICATES_BUCKET = createFakeBucket();
        const ids = await twoDogs({ submitted_by: memberId.owner, ...values });
        expect((await call("DELETE", path(write(ids.dogId)), who)).status).toBe(200);
        await expectDnaGone(ids);
      }
    });

    const dnaDeletions = async (dogId: string) =>
      (await db.select().from(dogAuditLogs).where(eq(dogAuditLogs.action, "dna_delete"))).filter(
        (row) => JSON.stringify(row.changes).includes(dogId)
      );

    it.each(routes)("logs the DNA removed with %s", async (_, who, path, values) => {
      const { dogId } = await twoDogs({ submitted_by: memberId.owner, ...values });
      expect((await call("DELETE", path(dogId), who)).status).toBe(200);
      expect(await dnaDeletions(dogId)).toMatchObject([{ dog_id: null, member_id: memberId[who] }]);
      const plain = await newDog("owner", { submitted_by: memberId.owner, ...values });
      expect((await call("DELETE", path(plain), who)).status).toBe(200);
      expect(await dnaDeletions(plain)).toEqual([]);
    });

    describe("of a dog the database will not let go", () => {
      /** A litter record holds on to its pup, so deleting the dog fails. */
      async function asSoldPup(dogId: string, buyer: Who) {
        const [litter] = await db
          .insert(litters)
          .values({ club_id: clubId, breeder_id: contactId.owner })
          .returning({ id: litters.id });
        await db
          .insert(litterPups)
          .values({ litter_id: litter.id, dog_id: dogId, status: "sold", buyer_contact_id: contactId[buyer] });
      }
      afterEach(async () => {
        await db.delete(litters).where(eq(litters.club_id, clubId));
      });

      it.each<[string, Who, number]>([
        ["kept by the breeder", "owner", 500],
        ["bought by someone else", "stranger", 409],
      ])("keeps the file and rows of a pup %s", async (_, buyer, status) => {
        const { dogId } = await twoDogs({ submitted_by: memberId.owner, status: "pending" });
        await db.update(dogs).set({ owner_id: contactId[buyer] }).where(eq(dogs.id, dogId));
        await asSoldPup(dogId, buyer);
        const keys = env.CERTIFICATES_BUCKET.keys();
        const row = await genotypeRow(dogId);
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        expect((await call("DELETE", `/api/dogs/${dogId}`, "owner")).status).toBe(status);
        log.mockRestore();
        expect(env.CERTIFICATES_BUCKET.keys()).toEqual(keys);
        expect(await genotypeRow(dogId)).toEqual(row);
        expect(await dnaDeletions(dogId)).toEqual([]);
      });
    });

    describe("by a submitter who may not manage the DNA", () => {
      const submitted = () => ({ status: "pending" as const, submitted_by: memberId.stranger });
      const remove = (dogId: string) => call("DELETE", `/api/dogs/${dogId}`, "stranger");

      it("is refused when there is DNA, without saying why", async () => {
        const { dogId } = await twoDogs(submitted());
        const keys = env.CERTIFICATES_BUCKET.keys();
        const res = await remove(dogId);
        expect(res.status).toBe(409);
        expect(((await res.json()) as { error: { message: string } }).error.message).toBe(
          "This dog can't be deleted. Contact the club."
        );
        expect(env.CERTIFICATES_BUCKET.keys()).toEqual(keys);
        expect(await genotypeRow(dogId)).toBeDefined();
      });

      it("works as before when there is none", async () => {
        const dogId = await newDog("owner", submitted());
        expect((await remove(dogId)).status).toBe(200);
        expect(await db.select().from(dogs).where(eq(dogs.id, dogId))).toEqual([]);
      });

      it("is refused for DNA uploaded while the deletion was starting", async () => {
        const donor = await newDog();
        await uploadOk(donor, syntheticDog({ seed: 1, markers: SMALL }));
        const dna = await dnaFrom(donor);
        const dogId = await newDog("owner", submitted());
        const res = await whileLocked(dogId, () => remove(dogId), dna(dogId));
        expect(res.status).toBe(409);
        expect(await genotypeRow(dogId)).toBeDefined();
      });
    });

    it("locks genotypes before results, as rebuilding does", async () => {
      const dogId = await newDog();
      await uploadOk(dogId, syntheticDog({ seed: 1, markers: SMALL }));
      const resultsFree = await whileHolding(
        sql`SELECT 1 FROM dog_genotypes WHERE dog_id = ${dogId} FOR UPDATE`,
        () => call("DELETE", `/api/genetics/dogs/${dogId}`, "owner"),
        sql`SELECT 1 FROM dog_genetic_results WHERE dog_id = ${dogId} FOR UPDATE NOWAIT`
      );
      expect(resultsFree).toBe(true);
    });

    it("re-checks access under the lock before deleting DNA", async () => {
      const { dogId } = await twoDogs();
      const keys = env.CERTIFICATES_BUCKET.keys();
      const res = await whileLocked(
        dogId,
        () => call("DELETE", `/api/genetics/dogs/${dogId}`, "owner"),
        (tx) => tx.update(dogs).set({ owner_id: contactId.stranger }).where(eq(dogs.id, dogId))
      );
      expect(res.status).toBe(404);
      expect(env.CERTIFICATES_BUCKET.keys()).toEqual(keys);
      expect(await genotypeRow(dogId)).toBeDefined();
    });

    it.each([
      ...routes,
      ["the owner deleting the DNA", "owner", (id: string) => `/api/genetics/dogs/${id}`, {}] as (typeof routes)[number],
    ])("keeps everything when storage fails: %s", async (_, who, path, values) => {
      const { dogId } = await twoDogs({ submitted_by: memberId.owner, ...values });
      const keys = env.CERTIFICATES_BUCKET.keys();
      env.CERTIFICATES_BUCKET.delete = async () => {
        throw new Error("storage down");
      };
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      expect((await call("DELETE", path(dogId), who)).status).toBe(500);
      log.mockRestore();
      expect(env.CERTIFICATES_BUCKET.keys()).toEqual(keys);
      expect(await genotypeRow(dogId)).toBeDefined();
      expect(await resultRow(dogId)).toBeDefined();
      expect(
        await db.select().from(dogs).where(and(eq(dogs.id, dogId), eq(dogs.club_id, clubId)))
      ).toHaveLength(1);
    });
  });
});
