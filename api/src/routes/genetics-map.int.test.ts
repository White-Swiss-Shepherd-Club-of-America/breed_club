/**
 * The diversity map and dog comparison, through the real app: above all, who can
 * tell which dog is which.
 *
 * DNA rows are written directly, which keeps these tests quick. They are
 * committed, so this file takes the same lock as the other DNA tests.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { compareDogs, encodeChromPos, pack } from "@breed-club/shared/genetics";
import worker from "../index.js";
import {
  clubs,
  contacts,
  dogAuditLogs,
  dogGeneticResults,
  dogGenotypes,
  dogs,
  geneticMaps,
  geneticMarkerLists,
  members,
  membershipTiers,
} from "../db/schema.js";
import * as store from "../lib/genetics/store.js";
import { createTestAuth } from "../test/auth.js";
import { createFakeBucket } from "../test/bucket.js";
import { getTestDb, lockDnaTables, TEST_DATABASE_URL } from "../test/db.js";
import { hasDb } from "../test/setup.js";
import { syntheticDog, type SyntheticDog } from "../test/synthetic-dna.js";

/** Watched, so that a test can tell whether a refused request read any DNA. */
vi.mock("../lib/genetics/store.js", async (original) => {
  const real = await original<typeof import("../lib/genetics/store.js")>();
  return { ...real, loadGenotype: vi.fn(real.loadGenotype) };
});

const MARKERS = 2000;
const dnaA = syntheticDog({ seed: 41, markers: MARKERS });
const dnaB = syntheticDog({ seed: 42, markers: MARKERS });

const { publicKey, token } = createTestAuth();

/** owner and stranger own dogs; approver can approve clearances; viewer sees genetics. */
const WHO = ["owner", "stranger", "viewer", "approver", "admin", "junior", "suspended"] as const;
type Who = (typeof WHO)[number];

interface Point {
  x: number;
  y: number;
  z: number;
  kind: "focus" | "mine" | "other";
  id?: string;
  name?: string;
}
interface MapBody {
  map: {
    label: string;
    version: string;
    preliminary: boolean;
    founderCount: number;
    varianceShare: number[];
  } | null;
  collected: number;
  target: number;
  waiting: number;
  points: Point[];
}

/** Percentile tables that make a percentile easy to predict from its value. */
const percentileTables = {
  froh: Array.from({ length: 101 }, (_, p) => p / 100),
  heterozygosity: Array.from({ length: 101 }, (_, p) => p / 200),
  shared: Array.from({ length: 101 }, (_, p) => p),
};

describe.skipIf(!hasDb)("map and comparison", () => {
  const db = getTestDb();
  const nonce = randomUUID().slice(0, 8);
  const env = {
    DATABASE_URL: TEST_DATABASE_URL,
    CLUB_SLUG: `map-${nonce}`,
    CLERK_SECRET_KEY: "sk_test_offline",
    CLERK_JWT_KEY: publicKey,
    CERTIFICATES_BUCKET: createFakeBucket(),
  };
  let clubId: string;
  let otherClubId: string;
  const contactId = {} as Record<Who, string>;
  const memberId = {} as Record<Who, string>;
  const listIds: string[] = [];
  let unlock: () => Promise<void>;
  let names = 0;
  let placed = 0;

  const call = (path: string, who?: Who, method = "GET", body?: unknown) =>
    worker.fetch(
      new Request(`http://localhost/api/genetics${path}`, {
        method,
        body: body === undefined ? undefined : JSON.stringify(body),
        headers: who ? { Authorization: `Bearer ${token(`user_${who}_${nonce}`)}` } : {},
      }),
      env as never
    );

  async function json<T>(path: string, who: Who): Promise<T> {
    const res = await call(path, who);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    return (await res.json()) as T;
  }
  const getMap = (who: Who, dog?: string) =>
    json<MapBody>(dog === undefined ? "/map" : `/map?dog=${encodeURIComponent(dog)}`, who);

  async function newDog(
    owner: Who | null = "owner",
    values: Partial<typeof dogs.$inferInsert> = {}
  ): Promise<string> {
    const [dog] = await db
      .insert(dogs)
      .values({
        club_id: clubId,
        registered_name: `Synthetic ${nonce} ${++names}`,
        owner_id: owner && contactId[owner],
        status: "approved",
        ...values,
      })
      .returning({ id: dogs.id });
    return dog.id;
  }

  async function markerList(dna: SyntheticDog) {
    const [list] = await db
      .insert(geneticMarkerLists)
      .values({
        lab: "embark",
        checksum: randomBytes(32).toString("hex"),
        marker_count: dna.codes.length,
        chrom_pos: encodeChromPos(dna.markers),
        names: dna.markers.names.join("\n"),
      })
      .returning({ id: geneticMarkerLists.id });
    listIds.push(list.id);
    return list.id;
  }

  let sharedList: string | undefined;
  /** DNA on file for a dog, not yet placed on any map. */
  async function giveDna(dogId: string, dna: SyntheticDog = dnaA, listId?: string) {
    const list = listId ?? (sharedList ??= await markerList(dna));
    const packed = pack(dna.codes);
    const hash = randomBytes(32).toString("hex");
    await db.insert(dogGenotypes).values({
      dog_id: dogId,
      marker_list_id: list,
      genotypes: packed,
      genotype_hash: hash,
      core_list_id: list,
      core_genotypes: packed,
      fingerprint: store.makeFingerprint(dna.codes, dna.markers.chrom),
      original_key: `genetics/${dogId}/original`,
      original_hash: hash,
      sample_number: `SAMPLE-${hash.slice(0, 12)}`,
      uploaded_by: memberId.admin,
      consented_by: memberId.admin,
      consented_at: new Date(),
      consent_version: "test",
    });
    await db.insert(dogGeneticResults).values({
      dog_id: dogId,
      call_rate: 0.99,
      heterozygosity: 0.2,
      froh: 0.31,
      method_version: 1,
    });
    return hash;
  }

  async function newMap(club = clubId, active = true, label = "Synthetic map") {
    const [map] = await db
      .insert(geneticMaps)
      .values({
        club_id: club,
        checksum: randomBytes(32).toString("hex"),
        label,
        version: "1",
        is_preliminary: true,
        is_active: active,
        founder_count: 31,
        contents: { varianceShare: [0.05, 0.04, 0.02], percentiles: percentileTables },
      })
      .returning({ id: geneticMaps.id });
    return map.id;
  }

  /** Puts a dog on a map, at coordinates no other dog has. */
  async function place(dogId: string, mapId: string) {
    const n = ++placed;
    await db
      .update(dogGeneticResults)
      .set({ map_id: mapId, x: n + 0.123456, y: -n, z: 0.5 })
      .where(eq(dogGeneticResults.dog_id, dogId));
    return { x: Math.round((n + 0.123456) * 1e4) / 1e4, y: -n, z: 0.5 };
  }

  async function mappedDog(mapId: string, owner: Who | null = "owner") {
    const id = await newDog(owner);
    await giveDna(id);
    return { id, at: await place(id, mapId) };
  }

  async function nameOf(dogId: string) {
    const [dog] = await db.select().from(dogs).where(eq(dogs.id, dogId));
    return dog.registered_name;
  }

  const sorted = (body: MapBody) => ({
    ...body,
    points: [...body.points].sort((a, b) => a.x - b.x),
  });
  const kinds = (body: MapBody) => body.points.map((p) => p.kind).sort();

  async function clear() {
    const both = [clubId, otherClubId];
    const ids = db.select({ id: dogs.id }).from(dogs).where(inArray(dogs.club_id, both));
    await db.delete(dogGeneticResults).where(inArray(dogGeneticResults.dog_id, ids));
    await db.delete(dogGenotypes).where(inArray(dogGenotypes.dog_id, ids));
    await db.delete(geneticMaps).where(inArray(geneticMaps.club_id, both));
    if (listIds.length) {
      await db.delete(geneticMarkerLists).where(inArray(geneticMarkerLists.id, listIds));
    }
    await db.delete(dogAuditLogs).where(inArray(dogAuditLogs.club_id, both));
    await db.delete(dogs).where(inArray(dogs.club_id, both));
    listIds.length = 0;
    sharedList = undefined;
  }

  beforeAll(async () => {
    unlock = await lockDnaTables();
    const [club, other] = await db
      .insert(clubs)
      .values([
        { name: `Map Club ${nonce}`, slug: env.CLUB_SLUG, breed_name: "Test Breed" },
        { name: `Other Club ${nonce}`, slug: `map-other-${nonce}`, breed_name: "Test Breed" },
      ])
      .returning({ id: clubs.id });
    clubId = club.id;
    otherClubId = other.id;
    await db.insert(membershipTiers).values([
      { club_id: clubId, slug: "junior", label: "Junior", level: 10 },
      { club_id: clubId, slug: "member", label: "Member", level: 20 },
      { club_id: clubId, slug: "admin", label: "Admin", level: 100 },
    ]);
    for (const who of WHO) {
      const [contact] = await db
        .insert(contacts)
        .values({ club_id: clubId, full_name: `${who} ${nonce}` })
        .returning({ id: contacts.id });
      // Suspension, as admin.ts does it, leaves the genetics flag behind.
      const suspended = who === "suspended";
      const [member] = await db
        .insert(members)
        .values({
          club_id: clubId,
          contact_id: contact.id,
          clerk_user_id: `user_${who}_${nonce}`,
          tier: suspended
            ? "non_member"
            : who === "admin" || who === "junior"
              ? who
              : "member",
          membership_status: suspended ? "suspended" : "active",
          can_view_genetics: who === "viewer" || suspended,
          can_approve_clearances: who === "approver",
        })
        .returning({ id: members.id });
      contactId[who] = contact.id;
      memberId[who] = member.id;
    }
  }, 120_000);

  beforeEach(async () => {
    vi.mocked(store.loadGenotype).mockClear();
    await clear();
  });

  afterAll(async () => {
    if (!clubId) return;
    const both = [clubId, otherClubId];
    await clear();
    await db.delete(members).where(inArray(members.club_id, both));
    await db.delete(contacts).where(inArray(contacts.club_id, both));
    await db.delete(membershipTiers).where(inArray(membershipTiers.club_id, both));
    await db.delete(clubs).where(inArray(clubs.id, both));
    await unlock();
  });

  describe("GET /map", () => {
    /** Two dogs of the owner's, one of the stranger's and one of nobody's. */
    async function fourDogs() {
      const map = await newMap();
      const first = await mappedDog(map);
      const second = await mappedDog(map);
      const theirs = await mappedDog(map, "stranger");
      const unowned = await mappedDog(map, null);
      return { map, first, second, theirs, unowned };
    }

    it("describes the active map", async () => {
      await newMap(clubId, false, "Old map");
      await newMap();
      const body = await getMap("stranger");
      expect(body).toEqual({
        map: {
          label: "Synthetic map",
          version: "1",
          preliminary: true,
          founderCount: 31,
          varianceShare: [0.05, 0.04, 0.02],
        },
        collected: 0,
        target: 30,
        waiting: 0,
        points: [],
      });
    });

    it("gives a member nothing that identifies other dogs", async () => {
      const map = await newMap();
      const owned = await newDog("owner");
      const hashes = [await giveDna(owned)];
      await place(owned, map);
      const unowned = await newDog(null);
      hashes.push(await giveDna(unowned));
      await place(unowned, map);

      const body = await getMap("stranger", owned);
      expect(body.points).toHaveLength(2);
      for (const p of body.points) {
        expect(p.kind).toBe("other");
        expect(Object.keys(p).sort()).toEqual(["kind", "x", "y", "z"]);
      }
      const text = JSON.stringify(body);
      const secrets = [
        owned,
        unowned,
        await nameOf(owned),
        await nameOf(unowned),
        ...hashes,
        ...hashes.map((h) => h.slice(0, 12)),
        contactId.owner,
      ];
      for (const secret of secrets) expect(text).not.toContain(secret);
    });

    it("does not highlight someone else's dog", async () => {
      const { first } = await fourDogs();
      const body = await getMap("stranger", first.id);
      expect(body.points.some((p) => p.kind === "focus")).toBe(false);
      expect(kinds(body)).toEqual(["mine", "other", "other", "other"]);
    });

    it("highlights and names an owner's dogs, with rounded coordinates", async () => {
      const { first, second } = await fourDogs();
      const body = await getMap("owner", first.id);
      expect(kinds(body)).toEqual(["focus", "mine", "other", "other"]);
      expect(body.points.find((p) => p.kind === "focus")).toEqual({
        ...first.at,
        kind: "focus",
        id: first.id,
        name: await nameOf(first.id),
      });
      expect(body.points.find((p) => p.kind === "mine")).toEqual({
        ...second.at,
        kind: "mine",
        id: second.id,
        name: await nameOf(second.id),
      });
      for (const p of body.points.filter((p) => p.kind === "other")) {
        expect(Object.keys(p).sort()).toEqual(["kind", "x", "y", "z"]);
      }
      // The database may spell an id differently from the address bar.
      expect(sorted(await getMap("owner", first.id.toUpperCase()))).toEqual(sorted(body));
    });

    it("highlights any dog, and names them all, for a genetics viewer", async () => {
      const { map, first, second, theirs, unowned } = await fourDogs();
      for (const who of ["viewer", "admin"] as const) {
        const body = await getMap(who, theirs.id);
        expect(kinds(body)).toEqual(["focus", "other", "other", "other"]);
        expect(body.points.find((p) => p.kind === "focus")!.id).toBe(theirs.id);
        expect(body.points.map((p) => p.id).sort()).toEqual(
          [first.id, second.id, theirs.id, unowned.id].sort()
        );
        for (const p of body.points) expect(p.name).toBe(await nameOf(p.id!));
      }
      const mine = await mappedDog(map, "viewer");
      const body = await getMap("viewer");
      expect(body.points.filter((p) => p.kind === "mine").map((p) => p.id)).toEqual([mine.id]);
    });

    it("names nobody else's dog to a clearance approver", async () => {
      const { first } = await fourDogs();
      const body = await getMap("approver", first.id);
      expect(kinds(body)).toEqual(["other", "other", "other", "other"]);
      for (const p of body.points) expect(Object.keys(p).sort()).toEqual(["kind", "x", "y", "z"]);
    });

    it("answers the same whatever is wrong with ?dog=", async () => {
      const { map, first } = await fourDogs();
      const pending = await newDog("stranger", { status: "pending" });
      await giveDna(pending);
      await place(pending, map);
      const waiting = await newDog("stranger");
      await giveDna(waiting);
      const noDna = await newDog("stranger");
      const [elsewhere] = await db
        .insert(dogs)
        .values({
          club_id: otherClubId,
          registered_name: `Elsewhere ${nonce}`,
          owner_id: contactId.stranger,
          status: "approved",
        })
        .returning({ id: dogs.id });
      await giveDna(elsewhere.id);
      await place(elsewhere.id, map);

      const fetchMap = async (query: string) => {
        const res = await call(`/map${query}`, "stranger");
        return {
          status: res.status,
          headers: Object.fromEntries(res.headers),
          body: sorted((await res.json()) as MapBody),
        };
      };
      const plain = await fetchMap("");
      expect(plain.status).toBe(200);
      // This club's approved dogs only: the other club's dog is in neither number.
      expect(plain.body.points).toHaveLength(4);
      expect(plain.body).toMatchObject({ collected: 5, waiting: 1 });
      const ignored = [
        "",
        "nonsense",
        "' or 1=1 --",
        randomUUID(),
        first.id, // not viewable
        pending,
        waiting,
        noDna,
        elsewhere.id,
      ];
      for (const id of ignored) {
        expect(await fetchMap(`?dog=${encodeURIComponent(id)}`)).toEqual(plain);
      }
    });

    it("shows nothing but a count while no map is loaded", async () => {
      const old = await newMap(clubId, false);
      const { id } = await mappedDog(old);
      await newMap(otherClubId);
      await giveDna(await newDog("stranger"));
      expect(await getMap("owner", id)).toEqual({
        map: null,
        collected: 2,
        target: 30,
        waiting: 0,
        points: [],
      });
    });

    it("counts dogs waiting for a place, and ignores places on another map", async () => {
      const old = await newMap(clubId, false, "Old map");
      const map = await newMap();
      const here = await mappedDog(map);
      await mappedDog(old);
      await giveDna(await newDog());
      await newDog(); // no DNA
      const body = await getMap("viewer");
      expect(body.points.map((p) => p.id)).toEqual([here.id]);
      expect(body).toMatchObject({ collected: 3, waiting: 2 });
    });

    it("neither counts nor shows a dog that is not approved", async () => {
      const map = await newMap();
      for (const status of ["pending", "rejected"]) {
        const id = await newDog("owner", { status });
        await giveDna(id);
        await place(id, map);
      }
      for (const who of ["owner", "viewer"] as const) {
        expect(await getMap(who)).toMatchObject({ collected: 0, waiting: 0, points: [] });
      }
    });

    it("shows a former owner their old dog as any other", async () => {
      const map = await newMap();
      const { id } = await mappedDog(map);
      await db.update(dogs).set({ owner_id: contactId.stranger }).where(eq(dogs.id, id));
      const body = await getMap("owner", id);
      expect(body.points).toEqual([expect.objectContaining({ kind: "other" })]);
      expect(Object.keys(body.points[0]).sort()).toEqual(["kind", "x", "y", "z"]);
    });

    it("puts the points in a different order from one request to the next", async () => {
      const map = await newMap();
      for (let i = 0; i < 10; i++) await mappedDog(map);
      const orders = new Set<string>();
      for (let i = 0; i < 20; i++) {
        const body = await getMap("stranger");
        expect(body.points).toHaveLength(10);
        orders.add(body.points.map((p) => p.x).join());
      }
      expect(orders.size).toBeGreaterThan(1);
    });

    it("is for members only", async () => {
      await mappedDog(await newMap());
      for (const who of ["junior", "suspended", undefined] as const) {
        const res = await call("/map", who);
        expect(res.status).toBe(403);
        expect(res.headers.get("Cache-Control")).toBe("private, no-store");
        expect(await res.json()).not.toHaveProperty("points");
      }
    });
  });

  describe("GET /compare", () => {
    interface Compared {
      sharedPct: number | null;
      percentile: number | null;
      comparable: boolean;
    }
    const expected = compareDogs(dnaA.codes, dnaB.codes, dnaA.markers.chrom).sharedPct;
    const compare = (who: Who, a: string, b: string) =>
      json<Compared>(`/compare?a=${a}&b=${b}`, who);

    async function twoDogs(owner: Who = "owner", other: Who = "owner") {
      const a = await newDog(owner);
      await giveDna(a, dnaA);
      const b = await newDog(other);
      await giveDna(b, dnaB);
      return { a, b };
    }

    it("compares an owner's two dogs, pending or not, without a percentile until there is a map", async () => {
      const { a, b } = await twoDogs();
      await db.update(dogs).set({ status: "pending" }).where(eq(dogs.id, b));
      expect(await compare("owner", a, b)).toEqual({
        sharedPct: expected,
        percentile: null,
        comparable: true,
      });
    });

    it("places the result among the active map's founder pairs", async () => {
      await newMap();
      const { a, b } = await twoDogs();
      const body = await compare("owner", a, b);
      expect(body.sharedPct).toBe(expected);
      expect(body.percentile).toBeCloseTo(expected, 4);
      expect(Object.keys(body).sort()).toEqual(["comparable", "percentile", "sharedPct"]);
    });

    it("lets a genetics viewer compare any two dogs, at any tier above the minimum", async () => {
      const { a, b } = await twoDogs("stranger", "junior");
      expect((await compare("viewer", a, b)).sharedPct).toBe(expected);
      expect((await compare("admin", a, b)).sharedPct).toBe(expected);
      const own = await twoDogs("junior", "junior");
      expect((await compare("junior", own.a, own.b)).sharedPct).toBe(expected);
    });

    it("says so when the two cannot be compared yet", async () => {
      await newMap();
      const a = await newDog();
      await giveDna(a, dnaA);
      const b = await newDog();
      await giveDna(b, dnaB, await markerList(dnaB));
      expect(await compare("owner", a, b)).toEqual({
        sharedPct: null,
        percentile: null,
        comparable: false,
      });
    });

    it("compares two dogs still waiting on the same earlier core list", async () => {
      const earlier = await markerList(dnaA);
      const a = await newDog();
      await giveDna(a, dnaA, earlier);
      const b = await newDog();
      await giveDna(b, dnaB, earlier);
      // A list with fewer markers has since become the core.
      const smaller = syntheticDog({ seed: 43, markers: MARKERS / 2 });
      await giveDna(await newDog(), smaller, await markerList(smaller));
      expect((await store.getCoreList(db))!.id).not.toBe(earlier);

      expect(await compare("owner", a, b)).toEqual({
        sharedPct: expected,
        percentile: null,
        comparable: true,
      });
    });

    it("gives one answer for every dog the viewer may not have, before reading any DNA", async () => {
      const { a: mine, b: theirs } = await twoDogs("owner", "stranger");
      const theirsWithoutDna = await newDog("stranger");
      const [elsewhere] = await db
        .insert(dogs)
        .values({
          club_id: otherClubId,
          registered_name: `Elsewhere ${nonce}`,
          owner_id: contactId.owner,
          status: "approved",
        })
        .returning({ id: dogs.id });
      const unknown = await call(`/compare?a=${mine}&b=${randomUUID()}`, "owner");
      const answer = await unknown.text();
      expect(unknown.status).toBe(404);

      const bad = [theirs, theirsWithoutDna, elsewhere.id, randomUUID(), "nonsense", ""];
      const queries = bad.flatMap((id) => [
        `a=${mine}&b=${id}`,
        `a=${id}&b=${mine}`,
        `a=${id}&b=${id}`,
      ]);
      queries.push("", `a=${mine}`, `b=${mine}`);
      for (const query of queries) {
        const res = await call(`/compare?${query}`, "owner");
        expect([res.status, await res.text()], query).toEqual([404, answer]);
        expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      }
      expect(store.loadGenotype).not.toHaveBeenCalled();
    });

    it("refuses a dog with no DNA on file", async () => {
      const { a } = await twoDogs();
      const bare = await newDog();
      for (const query of [`a=${a}&b=${bare}`, `a=${bare}&b=${a}`]) {
        const res = await call(`/compare?${query}`, "owner");
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({
          error: { code: "NO_DNA", message: "This dog has no DNA on file." },
        });
      }
    });

    it("refuses a dog compared with itself", async () => {
      const { a } = await twoDogs();
      for (const b of [a, a.toUpperCase()]) {
        expect((await call(`/compare?a=${a}&b=${b}`, "owner")).status).toBe(400);
      }
    });

    it("needs a signed-in member of level 10 or more", async () => {
      const { a, b } = await twoDogs("suspended", "suspended");
      for (const who of ["suspended", undefined] as const) {
        expect((await call(`/compare?a=${a}&b=${b}`, who)).status).toBe(403);
      }
    });
  });

  describe("GET /dogs/:id", () => {
    interface View {
      percentiles: { froh: number; heterozygosity: number; preliminary: boolean } | null;
      placement: { mapLabel: string; preliminary: boolean } | null;
    }
    const view = async (id: string, who: Who = "owner") => {
      const { percentiles, placement } = await json<View>(`/dogs/${id}`, who);
      return { percentiles, placement };
    };
    const percentiles = {
      froh: expect.closeTo(31, 3),
      heterozygosity: expect.closeTo(40, 3),
      preliminary: true,
    };

    it("has neither percentiles nor a place without a map", async () => {
      const id = await newDog();
      await giveDna(id);
      await place(id, await newMap(clubId, false));
      expect(await view(id)).toEqual({ percentiles: null, placement: null });
    });

    it("has neither without DNA", async () => {
      await newMap();
      expect(await view(await newDog())).toEqual({ percentiles: null, placement: null });
    });

    it("gives percentiles and the map the dog is on, but no coordinates", async () => {
      const { id } = await mappedDog(await newMap());
      const onMap = { mapLabel: "Synthetic map", preliminary: true };
      for (const who of ["owner", "viewer"] as const) {
        expect(await view(id, who)).toEqual({ percentiles, placement: onMap });
      }
      const res = await call(`/dogs/${id}/consent`, "owner", "PATCH", { researchConsent: true });
      expect(await res.json()).toMatchObject({ percentiles, placement: onMap });
    });

    it("does not call the percentiles of a full map preliminary", async () => {
      const map = await newMap();
      await db.update(geneticMaps).set({ is_preliminary: false }).where(eq(geneticMaps.id, map));
      const id = await newDog();
      await giveDna(id);
      expect((await view(id)).percentiles).toEqual({ ...percentiles, preliminary: false });
    });

    it("has no place while the dog will not appear on the map page", async () => {
      const old = await newMap(clubId, false, "Old map");
      const map = await newMap();
      const elsewhere = await mappedDog(old);
      const unplaced = await newDog();
      await giveDna(unplaced);
      const pending = await newDog("owner", { status: "pending" });
      await giveDna(pending);
      await place(pending, map);
      for (const id of [elsewhere.id, unplaced, pending]) {
        expect(await view(id)).toEqual({ percentiles, placement: null });
      }
    });
  });
});
