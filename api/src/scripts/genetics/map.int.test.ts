/**
 * Building a diversity map, loading it and placing dogs on it.
 *
 * Rows are committed, as in the genetics route tests, so this file takes the same
 * lock and every DNA row and marker list is removed before each test.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
  computeFigures,
  CONSENT_VERSION,
  encodeChromPos,
  mapFileSchema,
  METHOD_VERSION,
  pack,
  percentileOf,
  percentileTable,
  type MapFile,
  type MarkerList,
} from "@breed-club/shared/genetics";
import worker from "../../index.js";
import {
  clubs,
  contacts,
  dogAuditLogs,
  dogGeneticResults,
  dogGenotypes,
  dogs,
  geneticMapIndexes,
  geneticMaps,
  geneticMarkerLists,
  members,
  membershipTiers,
  parentageChecks,
} from "../../db/schema.js";
import * as schema from "../../db/schema.js";
import * as relations from "../../db/relations.js";
import * as placement from "../../lib/genetics/placement.js";
import { createTestAuth } from "../../test/auth.js";
import { createFakeBucket } from "../../test/bucket.js";
import { getTestDb, lockDnaTables, TEST_DATABASE_URL } from "../../test/db.js";
import { hasDb } from "../../test/setup.js";
import { syntheticDog, toTped, type SyntheticDog } from "../../test/synthetic-dna.js";
import { buildMap, buildMapFile, run } from "./build-map.js";
import { loadMapFile } from "./load-map.js";
import { fitAxes, leaveOneOut, project, selectMarkers } from "./pca.js";

/** Lets one test make placing fail with a failed statement, as a real fault would. */
const broken = vi.hoisted(() => ({ placing: false }));
vi.mock("../../lib/genetics/placement.js", async (original) => {
  const real = await original<typeof import("../../lib/genetics/placement.js")>();
  const { sql } = await import("drizzle-orm");
  return {
    ...real,
    placeUpload: async (...args: Parameters<typeof real.placeUpload>) => {
      if (broken.placing) await args[0].execute(sql`select 1 / 0`);
      return real.placeUpload(...args);
    },
  };
});

// An upload needs at least 10,000 markers.
const MARKERS = 11_000;

/** Made once: 50 founders in three families, so that the axes have something to find. */
const founderDna = Array.from({ length: 50 }, (_, i) =>
  syntheticDog({ seed: 100 + i, markers: MARKERS, group: i % 3 })
);
const list: MarkerList = founderDna[0].markers;

const sha = async (bytes: Uint8Array) =>
  Buffer.from(await crypto.subtle.digest("SHA-256", bytes as BufferSource)).toString("hex");

const founderInput = async (count: number) =>
  Promise.all(
    founderDna.slice(0, count).map(async (dna) => ({
      id: randomUUID(),
      codes: dna.codes,
      hash: await sha(pack(dna.codes)),
    }))
  );

const build = async (count: number, extra: Partial<Parameters<typeof buildMapFile>[0]> = {}) =>
  buildMapFile({
    dogs: await founderInput(count),
    markers: list,
    label: "Test map",
    version: "1",
    allowSmall: true,
    ...extra,
  });

/** Every `keep`th-of-ten markers of a list, with the dog's codes at them. */
function thin(dna: SyntheticDog, keep: number) {
  const at = list.names.map((_, i) => i).filter((i) => i % 10 < keep);
  const markers: MarkerList = {
    chrom: Uint8Array.from(at, (i) => dna.markers.chrom[i]),
    pos: Uint32Array.from(at, (i) => dna.markers.pos[i]),
    names: at.map((i) => dna.markers.names[i]),
  };
  return { ...dna, markers, codes: Uint8Array.from(at, (i) => dna.codes[i]) };
}

let file40: MapFile;
let file50: MapFile;
beforeAll(async () => {
  file40 = await build(40, { version: "40" });
  file50 = await build(50, { version: "50" });
}, 60_000);

describe("percentiles", () => {
  it("takes 101 values by linear interpolation between the ordered values", () => {
    const table = percentileTable([30, 10, 20]);
    expect(table).toHaveLength(101);
    expect([table[0], table[25], table[50], table[100]]).toEqual([10, 15, 20, 30]);
  });

  it("reads a value back, halfway along ties and clamped outside the table", () => {
    const table = percentileTable([10, 20, 30]);
    expect(percentileOf(table, 15)).toBeCloseTo(25);
    expect(percentileOf(table, 5)).toBe(0);
    expect(percentileOf(table, 35)).toBe(100);
    // Half the values are 0: a dog at 0 is in the middle of them, not below them all.
    const tied = percentileTable([0, 0, 0, 1, 2]);
    expect(percentileOf(tied, 0)).toBe(25);
    expect(percentileOf(percentileTable([7, 7, 7]), 7)).toBe(50);
  });

  it("matches values that have been through a real column", () => {
    const table = percentileTable([0.1, 0.3, 0.3, 0.3, 0.5]);
    expect(percentileOf(table, Math.fround(0.3))).toBe(50);
  });
});

describe("building a map", () => {
  it("needs 30 founders unless the map is preliminary", async () => {
    await expect(build(29, { allowSmall: false })).rejects.toThrow(/30/);
    expect((await build(29)).preliminary).toBe(true);
    expect((await build(49, { allowSmall: false })).preliminary).toBe(true);
    expect(file50.preliminary).toBe(false);
    await expect(build(3)).rejects.toThrow(/at least 4/);
  });

  it("holds no dog ID or name", async () => {
    const input = await founderInput(30);
    const file = buildMapFile({
      dogs: input,
      markers: list,
      label: "Test map",
      version: "1",
      allowSmall: false,
    });
    const text = JSON.stringify(file);
    for (const dog of input) expect(text).not.toContain(dog.id);
    expect(mapFileSchema.parse(JSON.parse(text))).toEqual(file);
    expect(file.founderHashes).toEqual(input.map((d) => d.hash).sort());
    expect(file.founderCount).toBe(30);
  });

  it("names founders the map pulls to the center, in no file", async () => {
    const usual = await founderInput(40);
    const input = { markers: list, label: "Test map", version: "1", allowSmall: true };
    const plain = buildMap({ ...input, dogs: usual });
    expect(plain.shrunk).toEqual([]);
    expect(plain.founderScale[0]).toBeGreaterThan(0.5);
    // Three families need two axes, so the third is flat.
    expect(plain.founderScale[2]).toBeLessThan(0.2);

    const apart = syntheticDog({ seed: 6000, markers: MARKERS, group: 9 });
    const id = randomUUID();
    const added = { id, codes: apart.codes, hash: await sha(pack(apart.codes)) };
    const { file, shrunk } = buildMap({ ...input, dogs: [...usual, added] });
    expect(shrunk).toEqual([id]);
    expect(JSON.stringify(file)).not.toContain(id);
  });

  it("turns a rebuilt map to lie along the previous one", async () => {
    const dogsIn = await founderInput(40);
    const input = {
      dogs: dogsIn,
      markers: list,
      label: "Test map",
      version: "2",
      allowSmall: true,
    };
    const at = (file: MapFile, i: number) =>
      placement.placeDog(
        founderDna[i].codes,
        placement.encodeMapIndex(file, list),
        file.founderHashes.includes(dogsIn[i].hash)
      );
    // The previous map with two axes swapped and the third flipped, as a mirror
    // image of a map is an equally good fit of the same dogs.
    const from = [1, 0, 2];
    const sign = [1, 1, -1];
    const turned: MapFile = {
      ...file50,
      founderMatrix: [0, 1, 2].flatMap((i) =>
        [0, 1, 2].map((j) => sign[i] * sign[j] * file50.founderMatrix[from[i] * 3 + from[j]])
      ),
      markers: {
        ...file50.markers,
        weights: [0, 1, 2].map((k) =>
          file50.markers.weights[from[k]].map((w) => sign[k] * w)
        ) as MapFile["markers"]["weights"],
      },
    };
    const moved = (file: MapFile) =>
      dogsIn.reduce((sum, _, i) => {
        const before = at(turned, i);
        return sum + Math.hypot(...at(file, i).map((v, k) => v - before[k]));
      }, 0);

    const aligned = buildMap({ ...input, previous: turned });
    expect(aligned.unaligned).toBe(false);
    expect(moved(aligned.file)).toBeLessThan(moved(buildMapFile(input)) / 4);
    // Turned, so the founder correction is no longer one number per axis.
    expect(Math.abs(aligned.file.founderMatrix[1])).toBeGreaterThan(0);
    expect(buildMapFile(input).founderMatrix[1]).toBe(0);

    const strangers = { ...file50.markers, names: file50.markers.names.map((n) => `x${n}`) };
    const unaligned = buildMap({ ...input, previous: { ...file50, markers: strangers } });
    expect(unaligned.unaligned).toBe(true);
    expect(unaligned.file.founderMatrix).toEqual(buildMapFile(input).founderMatrix);
  });
});

describe("the map index", () => {
  const markers = () =>
    selectMarkers(
      founderDna.map((d) => d.codes),
      list.chrom,
      list.pos
    );
  const axes = () =>
    fitAxes(
      founderDna.map((d) => d.codes),
      markers()
    );

  it("places a dog on a full list exactly where project() does", () => {
    const index = placement.encodeMapIndex(file50, list);
    const newcomer = syntheticDog({ seed: 999, markers: MARKERS }).codes.slice();
    // Missing, and a pair of letters the founders never showed.
    newcomer[markers()[0]] = 0;
    newcomer[markers()[1]] = 11;
    const expected = project(newcomer, markers(), axes());
    placement
      .placeDog(newcomer, index, false)
      .forEach((v, k) => expect(v).toBeCloseTo(expected[k], 5));
  });

  it("applies the founder correction to founders only", () => {
    const index = placement.encodeMapIndex(file50, list);
    const codes = founderDna[0].codes;
    const plain = placement.placeDog(codes, index, false);
    const m = file50.founderMatrix;
    placement
      .placeDog(codes, index, true)
      .forEach((v, c) =>
        expect(v).toBeCloseTo(plain[0] * m[c] + plain[1] * m[3 + c] + plain[2] * m[6 + c], 8)
      );
  });

  it("makes up for missing markers, and gives up below half of them", () => {
    const some = thin(founderDna[0], 7);
    const index = placement.encodeMapIndex(file50, some.markers);
    const available = new Set(some.markers.names);
    const share = (axis: number[]) => {
      const sum = (keep: (i: number) => boolean) =>
        axis.reduce((total, w, i) => (keep(i) ? total + w * w : total), 0);
      return sum(() => true) / sum((i) => available.has(file50.markers.names[i]));
    };
    // The same dog with the absent markers unreadable, on the full list, gives the unscaled sum.
    const gaps = founderDna[0].codes.map((c, i) => (i % 10 < 7 ? c : 0));
    const raw = placement.placeDog(gaps, placement.encodeMapIndex(file50, list), false);
    placement
      .placeDog(some.codes, index, false)
      .forEach((v, k) => expect(v).toBeCloseTo(raw[k] * share(file50.markers.weights[k]), 5));

    expect(placement.encodeMapIndex(file50, thin(founderDna[0], 4).markers)).toHaveLength(0);
  });

  it("leaves an axis with no weight at 0", () => {
    const flat = structuredClone(file50);
    flat.markers.weights[2] = flat.markers.weights[2].map(() => 0);
    const some = thin(founderDna[0], 7);
    const at = placement.placeDog(some.codes, placement.encodeMapIndex(flat, some.markers), false);
    expect(at[2]).toBe(0);
  });

  it("places 20,000 markers quickly", () => {
    const dna = syntheticDog({ seed: 1, markers: 20_000 });
    const names = dna.markers.names;
    const big: MapFile = {
      ...file50,
      markers: {
        names,
        counted: "1".repeat(names.length),
        other: "2".repeat(names.length),
        means: names.map(() => 1),
        weights: [names.map(() => 0.001), names.map(() => 0.001), names.map(() => 0.001)],
      },
    };
    const index = placement.encodeMapIndex(big, dna.markers);
    for (let i = 0; i < 20; i++) placement.placeDog(dna.codes, index, true);
    const start = performance.now();
    for (let i = 0; i < 100; i++) placement.placeDog(dna.codes, index, true);
    const each = (performance.now() - start) / 100;
    console.info(`placeDog ${each.toFixed(2)} ms, index ${index.length} bytes`);
    expect(each).toBeLessThan(5);
  });
});

describe.skipIf(!hasDb)("loading a map", () => {
  const db = getTestDb();
  const nonce = randomUUID().slice(0, 8);
  const { publicKey, token } = createTestAuth();
  const env = {
    DATABASE_URL: TEST_DATABASE_URL,
    CLUB_SLUG: `map-${nonce}`,
    CLERK_SECRET_KEY: "sk_test_offline",
    CLERK_JWT_KEY: publicKey,
    CERTIFICATES_BUCKET: createFakeBucket(),
  };
  const admin = `user_map_${nonce}`;
  let clubId: string;
  let otherClubId: string;
  let memberId: string;
  let unlock: () => Promise<void>;
  let names = 0;
  const checksums = new Set<string>();

  async function newDog(values: Partial<typeof dogs.$inferInsert> = {}) {
    const [dog] = await db
      .insert(dogs)
      .values({
        club_id: clubId,
        registered_name: `Synthetic ${nonce} ${++names}`,
        status: "approved",
        ...values,
      })
      .returning({ id: dogs.id });
    return dog.id;
  }

  async function markerChecksum(markers: MarkerList) {
    const bytes = Buffer.concat([encodeChromPos(markers), Buffer.from(markers.names.join("\n"))]);
    const checksum = await sha(bytes);
    checksums.add(checksum);
    return checksum;
  }

  async function markerList(markers: MarkerList) {
    const checksum = await markerChecksum(markers);
    await db
      .insert(geneticMarkerLists)
      .values({
        lab: "embark",
        checksum,
        marker_count: markers.names.length,
        chrom_pos: encodeChromPos(markers),
        names: markers.names.join("\n"),
      })
      .onConflictDoNothing();
    const [row] = await db
      .select({ id: geneticMarkerLists.id })
      .from(geneticMarkerLists)
      .where(eq(geneticMarkerLists.checksum, checksum));
    return row.id;
  }

  /** Stores DNA directly, as an upload on the core list would have before any map. */
  async function storeDna(dogId: string, dna: SyntheticDog, methodVersion = METHOD_VERSION) {
    const listId = await markerList(dna.markers);
    const packed = pack(dna.codes);
    await db.insert(dogGenotypes).values({
      dog_id: dogId,
      marker_list_id: listId,
      genotypes: packed,
      genotype_hash: await sha(packed),
      core_list_id: listId,
      core_genotypes: packed,
      fingerprint: new Uint8Array(256),
      original_key: "unused",
      original_hash: "unused",
      uploaded_by: memberId,
      consented_by: memberId,
      consented_at: new Date(),
      consent_version: CONSENT_VERSION,
    });
    const figures = computeFigures(dna.codes, dna.markers.chrom, dna.markers.pos);
    await db.insert(dogGeneticResults).values({
      dog_id: dogId,
      call_rate: figures.callRate,
      heterozygosity: figures.heterozygosity,
      froh: methodVersion === METHOD_VERSION ? figures.froh : -1,
      method_version: methodVersion,
    });
  }

  async function founders(count = 50) {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      ids.push(await newDog());
      await storeDna(ids[i], founderDna[i]);
    }
    return ids;
  }

  async function upload(dogId: string, dna: SyntheticDog) {
    const data = new FormData();
    const fields = {
      original: new Blob([`1 original ${dogId}`]),
      genotypes: new Blob([pack(dna.codes) as BlobPart]),
      markerListChecksum: await markerChecksum(dna.markers),
      chromPos: new Blob([encodeChromPos(dna.markers) as BlobPart]),
      markerNames: dna.markers.names.join("\n"),
      consent: "true",
      consentVersion: CONSENT_VERSION,
      researchConsent: "false",
    };
    for (const [key, value] of Object.entries(fields)) data.set(key, value);
    const res = await worker.fetch(
      new Request(`http://localhost/api/genetics/dogs/${dogId}/dna`, {
        method: "POST",
        body: data,
        headers: { Authorization: `Bearer ${token(admin)}` },
      }),
      env as never
    );
    expect(res.status).toBe(201);
  }

  async function resultOf(dogId: string) {
    const [row] = await db
      .select()
      .from(dogGeneticResults)
      .where(eq(dogGeneticResults.dog_id, dogId));
    return row;
  }
  const maps = () => db.select().from(geneticMaps).where(eq(geneticMaps.club_id, clubId));
  const activeMap = async () => (await maps()).filter((m) => m.is_active);
  const load = (file: MapFile) => loadMapFile(db, clubId, file);

  async function clear() {
    const ids = db
      .select({ id: dogs.id })
      .from(dogs)
      .where(inArray(dogs.club_id, [clubId, otherClubId]));
    await db.delete(parentageChecks).where(inArray(parentageChecks.dog_id, ids));
    await db.delete(dogGeneticResults).where(inArray(dogGeneticResults.dog_id, ids));
    await db.delete(dogGenotypes).where(inArray(dogGenotypes.dog_id, ids));
    await db.delete(geneticMaps).where(inArray(geneticMaps.club_id, [clubId, otherClubId]));
    if (checksums.size) {
      await db
        .delete(geneticMarkerLists)
        .where(inArray(geneticMarkerLists.checksum, [...checksums]));
    }
    await db.delete(dogAuditLogs).where(inArray(dogAuditLogs.club_id, [clubId, otherClubId]));
    await db.delete(dogs).where(inArray(dogs.club_id, [clubId, otherClubId]));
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
    await db
      .insert(membershipTiers)
      .values({ club_id: clubId, slug: "admin", label: "Admin", level: 100 });
    const [contact] = await db
      .insert(contacts)
      .values({ club_id: clubId, full_name: `Admin ${nonce}` })
      .returning({ id: contacts.id });
    const [member] = await db
      .insert(members)
      .values({
        club_id: clubId,
        contact_id: contact.id,
        clerk_user_id: admin,
        tier: "admin",
        membership_status: "active",
      })
      .returning({ id: members.id });
    memberId = member.id;
  }, 120_000);

  beforeEach(async () => {
    broken.placing = false;
    env.CERTIFICATES_BUCKET = createFakeBucket();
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

  it("loads once, and again without changing anything", async () => {
    const ids = await founders(5);
    expect(await load(file50)).toEqual({ changed: true, placed: 5 });
    const before = await resultOf(ids[0]);
    expect(await load(structuredClone(file50))).toEqual({ changed: false, placed: 0 });
    expect(await resultOf(ids[0])).toEqual(before);
    const [map] = await maps();
    expect(await maps()).toHaveLength(1);
    expect(map).toMatchObject({
      is_active: true,
      label: "Test map",
      version: "50",
      is_preliminary: false,
      founder_count: 50,
    });
    const [{ type }] = await db
      .select({ type: sql<string>`jsonb_typeof(${geneticMaps.contents})` })
      .from(geneticMaps)
      .where(eq(geneticMaps.id, map.id));
    expect(type).toBe("object");
  });

  it("moves every dog to a second map, and back to the first", async () => {
    const ids = await founders(5);
    await load(file50);
    const [first] = await activeMap();
    expect(await load(file40)).toEqual({ changed: true, placed: 5 });
    const [second, ...others] = await activeMap();
    expect(others).toEqual([]);
    expect(second.id).not.toBe(first.id);
    for (const id of ids) expect((await resultOf(id)).map_id).toBe(second.id);

    expect(await load(file50)).toEqual({ changed: true, placed: 5 });
    expect((await activeMap()).map((m) => m.id)).toEqual([first.id]);
    expect(await maps()).toHaveLength(2);
    expect((await resultOf(ids[0])).map_id).toBe(first.id);
  });

  it("puts a founder at its corrected axis score", async () => {
    const [id] = await founders(1);
    await load(file50);
    const codes = founderDna.map((d) => d.codes);
    const markers = selectMarkers(codes, list.chrom, list.pos);
    const axes = fitAxes(codes, markers);
    const { founderScale } = leaveOneOut(codes, markers, axes);
    const { x, y, z } = await resultOf(id);
    [x, y, z].forEach((v, k) =>
      expect(Math.abs(v! - axes.scores[0][k] * founderScale[k])).toBeLessThan(1e-2)
    );
  });

  it("places a dog missing 30% of the markers, but not one missing 60%", async () => {
    const most = await newDog();
    const few = await newDog();
    await storeDna(most, thin(founderDna[0], 7));
    await storeDna(few, thin(founderDna[1], 4));
    expect(await load(file50)).toEqual({ changed: true, placed: 1 });
    expect((await resultOf(most)).x).not.toBeNull();
    expect(await resultOf(few)).toMatchObject({ x: null, y: null, z: null, map_id: null });
  });

  it("takes a dog off the old map when the new one cannot place it", async () => {
    const some = thin(founderDna[0], 7);
    const id = await newDog();
    await storeDna(id, some);
    await load(file50);
    const at = new Set(some.markers.names);
    // A map made mostly of markers this dog's chip lacks.
    const renamed = file40.markers.names.map((n, i) => (at.has(n) && i % 2 ? n : `x${n}`));
    await load({ ...file40, markers: { ...file40.markers, names: renamed } });
    expect(await resultOf(id)).toMatchObject({ x: null, y: null, z: null, map_id: null });
  });

  it("recalculates figures from an older method", async () => {
    const id = await newDog();
    await storeDna(id, founderDna[0], 0);
    await load(file50);
    const figures = computeFigures(founderDna[0].codes, list.chrom, list.pos);
    const result = await resultOf(id);
    expect(result.method_version).toBe(METHOD_VERSION);
    expect(result.froh).toBeCloseTo(figures.froh, 6);
    expect(result.x).not.toBeNull();
  });

  it("rejects a malformed file and keeps the previous map", async () => {
    await founders(2);
    await load(file50);
    const [before] = await activeMap();
    const short = { ...file40, markers: { ...file40.markers, means: [1] } };
    const bad: unknown[] = [
      short,
      { ...file40, founderMatrix: [1] },
      { ...file40, version: "v".repeat(51) },
      { ...file40, markers: { ...file40.markers, other: file40.markers.counted } },
      {
        ...file40,
        markers: { ...file40.markers, counted: "5".repeat(file40.markers.names.length) },
      },
      {},
    ];
    for (const file of bad) await expect(load(file as MapFile)).rejects.toThrow();
    expect(await maps()).toEqual([before]);
  });

  it("places an upload on a known list at once", async () => {
    await founders(5);
    await load(file50);
    const [map] = await activeMap();
    const newcomer = syntheticDog({ seed: 500, markers: MARKERS });
    const id = await newDog();
    await upload(id, newcomer);
    const expected = placement.placeDog(
      newcomer.codes,
      placement.encodeMapIndex(file50, list),
      false
    );
    const result = await resultOf(id);
    expect(result.map_id).toBe(map.id);
    [result.x, result.y, result.z].forEach((v, k) => expect(v).toBeCloseTo(expected[k], 4));

    // The same file as a founder's gets the founder correction.
    const again = await newDog();
    await upload(again, founderDna[7]);
    const founder = placement.placeDog(
      founderDna[7].codes,
      placement.encodeMapIndex(file50, list),
      true
    );
    expect((await resultOf(again)).x).toBeCloseTo(founder[0], 4);
  });

  it("stores an upload on an unseen core list unplaced, and places it at the next load", async () => {
    const ids = await founders(3);
    await load(file50);
    const before = await resultOf(ids[0]);
    const smaller = syntheticDog({ seed: 501, markers: 10_500 });
    const id = await newDog();
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    await upload(id, smaller);
    expect(warned).toHaveBeenCalledWith(expect.stringMatching(/load-map.*again/));
    warned.mockRestore();
    expect(await resultOf(id)).toMatchObject({ x: null, map_id: null });
    // The others were rebuilt on the new core and stay where they were.
    const [genotype] = await db.select().from(dogGenotypes).where(eq(dogGenotypes.dog_id, ids[0]));
    expect(genotype.core_list_id).not.toBe(genotype.marker_list_id);
    expect(await resultOf(ids[0])).toMatchObject({ x: before.x, map_id: before.map_id });

    expect(await load(file50)).toEqual({ changed: false, placed: 1 });
    expect((await resultOf(id)).map_id).toBe(before.map_id);
    const [map] = await activeMap();
    const indexes = await db
      .select()
      .from(geneticMapIndexes)
      .where(eq(geneticMapIndexes.map_id, map.id));
    expect(indexes).toHaveLength(2);
    const expected = placement.placeDog(
      smaller.codes,
      placement.encodeMapIndex(file50, smaller.markers),
      false
    );
    expect((await resultOf(id)).x).toBeCloseTo(expected[0], 4);
  });

  it("keeps an upload, unplaced, when placing it fails", async () => {
    await founders(2);
    await load(file50);
    broken.placing = true;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const id = await newDog();
    await upload(id, founderDna[9]);
    expect(await resultOf(id)).toMatchObject({ x: null, map_id: null });
    const text = String(logged.mock.calls);
    expect(text).toContain(id);
    expect(text).not.toContain(await sha(pack(founderDna[9].codes)));
    logged.mockRestore();
  });

  /**
   * Connections for tests that need two things at once: `loader` and uploads are
   * named, so that waiting() counts their lock waits and nobody else's. `held`
   * is a transaction of its own for them to wait on.
   */
  async function overlap(
    body: (tools: {
      loading: (file: MapFile) => ReturnType<typeof loadMapFile>;
      held: postgres.ReservedSql;
      waiting: (count: number) => Promise<unknown>;
    }) => Promise<void>
  ) {
    const name = `map-test-${nonce}`;
    const named = postgres(TEST_DATABASE_URL, { max: 1, connection: { application_name: name } });
    const other = postgres(TEST_DATABASE_URL, { max: 1 });
    const poll = postgres(TEST_DATABASE_URL, { max: 1 });
    const url = new URL(TEST_DATABASE_URL);
    url.searchParams.set("application_name", name);
    env.DATABASE_URL = url.toString();
    try {
      const held = await other.reserve();
      await held`begin`;
      await body({
        loading: (file) =>
          loadMapFile(drizzle(named, { schema: { ...schema, ...relations } }), clubId, file),
        held,
        waiting: (count) =>
          vi.waitFor(
            async () => {
              const [{ n }] = await poll<{ n: number }[]>`
                select count(*)::int as n from pg_stat_activity
                where application_name = ${name} and wait_event_type = 'Lock'`;
              expect(n).toBeGreaterThanOrEqual(count);
            },
            { timeout: 3000, interval: 20 }
          ),
      });
      held.release();
    } finally {
      env.DATABASE_URL = TEST_DATABASE_URL;
      // The blocker first: ending it frees anything still waiting on it.
      await other.end({ timeout: 1 });
      await named.end({ timeout: 5 });
      await poll.end({ timeout: 5 });
    }
  }

  it("puts an upload that overlaps a load on the new map", async () => {
    const ids = await founders(3);
    await load(file50);
    const id = await newDog();
    await overlap(async ({ loading, held, waiting }) => {
      await held`select 1 from dog_genetic_results where dog_id = ${ids[0]} for update`;
      const loaded = loading(file40);
      // The loader now holds the map rows and waits for the row above.
      await waiting(1);
      const uploaded = upload(id, founderDna[9]);
      await waiting(2);
      await held`commit`;
      await Promise.all([loaded, uploaded]);
    });
    const [map] = await activeMap();
    expect(map.version).toBe("40");
    expect((await resultOf(id)).map_id).toBe(map.id);
    expect((await resultOf(id)).x).not.toBeNull();
  });

  it.each([
    ["another dog's, so sure to have an index", true],
    ["on no committed dog, so without an index", false],
  ])("places a dog whose core list changes during a load to one %s", async (_, inUse) => {
    const [id] = await founders(3);
    const smaller = thin(founderDna[0], 9);
    const listId = await markerList(smaller.markers);
    if (inUse) await storeDna(await newDog(), thin(founderDna[20], 9));
    await load(file50);

    await overlap(async ({ loading, held, waiting }) => {
      // What rebuildCore does, not yet committed.
      await held`
        update dog_genotypes
        set core_list_id = ${listId}, core_genotypes = ${Buffer.from(pack(smaller.codes))}
        where dog_id = ${id}`;
      const loaded = loading(file40);
      await waiting(1);
      await held`commit`;
      await loaded;
    });

    const [map] = await activeMap();
    const result = await resultOf(id);
    expect(result.map_id).toBe(map.id);
    const expected = placement.placeDog(
      smaller.codes,
      placement.encodeMapIndex(file40, smaller.markers),
      true
    );
    [result.x, result.y, result.z].forEach((v, k) => expect(v).toBeCloseTo(expected[k], 4));
  });

  describe("the build command", () => {
    let folder: string;
    let out: string[];
    let log: string[];
    const command = (...args: string[]) =>
      run(args, {
        db,
        clubId,
        cwd: folder,
        out: (s) => out.push(s),
        log: (s) => log.push(s),
      });
    const founding = (ids: string[]) =>
      writeFile(join(folder, "founders.yaml"), ids.map((id) => `- ${id}  # x\n`).join(""));
    const building = (...extra: string[]) =>
      command(
        ...["--founders", "founders.yaml", "--label", "Test map", "--version", "1"],
        ...["--out", "map.json", "--preliminary", ...extra]
      );

    beforeAll(async () => {
      folder = await mkdtemp(join(tmpdir(), "map-"));
    });
    beforeEach(() => {
      out = [];
      log = [];
    });
    afterAll(async () => {
      await rm(folder, { recursive: true, force: true });
    });

    it("suggests approved dogs with DNA as YAML that it reads back", async () => {
      const ids = await founders(6);
      const pending = await newDog({ status: "pending" });
      await storeDna(pending, founderDna[6]);
      await newDog();
      await command("--suggest-founders");
      const lines = out.join("\n").trim().split("\n");
      expect(lines.map((l) => l.split(/\s+/)[1])).toEqual([...ids].sort());
      expect(lines[0]).toMatch(/^- [0-9a-f-]{36} {2}# Synthetic /);

      await writeFile(join(folder, "founders.yaml"), out.join("\n"));
      await building();
      const file = mapFileSchema.parse(
        JSON.parse(await readFile(join(folder, "map.json"), "utf8"))
      );
      expect(file.founderCount).toBe(6);
      expect(log.join("\n")).toMatch(/median error/i);
      expect(log.join("\n")).toMatch(/scale.*axes.*\d\.\d\d, \d\.\d\d, \d\.\d\d/i);
    });

    it("warns of a flat axis and names each founder it cannot show fairly", async () => {
      const ids = await founders(30);
      const apart = await newDog();
      await storeDna(apart, syntheticDog({ seed: 6000, markers: MARKERS, group: 9 }));
      await founding([...ids, apart]);
      await building();
      const said = log.join("\n");
      expect(said).toMatch(/axis 3 is flat/);
      expect(said).toContain(`founder ${apart}`);
      expect(said).toMatch(/More dogs of its line may help/);
      for (const id of ids) expect(said).not.toContain(id);
      expect(await readFile(join(folder, "map.json"), "utf8")).not.toContain(apart);
    });

    it("stops on a founder that is not approved", async () => {
      const ids = await founders(4);
      const waiting = await newDog({ status: "pending" });
      await storeDna(waiting, founderDna[4]);
      await founding([...ids, waiting]);
      await expect(building()).rejects.toThrow(new RegExp(`not approved: ${waiting}`, "i"));
    });

    it("stops on a founder it cannot use", async () => {
      const ids = await founders(4);
      const [stranger] = await db
        .insert(dogs)
        .values({ club_id: otherClubId, registered_name: `Elsewhere ${nonce}` })
        .returning({ id: dogs.id });
      const bare = await newDog();
      const unknown = randomUUID();
      const cases: [string[], RegExp][] = [
        [[...ids, unknown], new RegExp(`unknown.*${unknown}`, "i")],
        [[...ids, ids[0].toUpperCase()], new RegExp(`twice.*${ids[0]}`, "i")],
        [[...ids, stranger.id], new RegExp(`another club.*${stranger.id}`, "i")],
        [[...ids, bare], new RegExp(`no DNA.*${bare}`, "i")],
        [[...ids, "not-an-id"], /line 5/i],
      ];
      for (const [list, message] of cases) {
        await founding(list);
        await expect(building()).rejects.toThrow(message);
      }
    });

    it("stops when an original file differs from the database", async () => {
      const ids = await founders(4);
      await founding(ids);
      await writeFile(join(folder, `${ids[0]}.tped`), toTped(founderDna[0]));
      const altered = founderDna[1].codes.slice();
      altered[0] = altered[0] === 0 ? 1 : 0;
      await writeFile(
        join(folder, `${ids[1]}.tped`),
        toTped({ markers: founderDna[1].markers, codes: altered })
      );
      await expect(building("--originals", ".")).rejects.toThrow(ids[1]);
      await expect(building("--originals", ".")).rejects.not.toThrow(ids[0]);

      await writeFile(join(folder, `${ids[1]}.tped`), "not a tped");
      await expect(building("--originals", ".")).rejects.toThrow(`${ids[1]}.tped: `);

      await writeFile(join(folder, `${ids[1]}.tped`), toTped(founderDna[1]));
      await building("--originals", ".");
      expect(log.join("\n")).toMatch(/2 founders have no file/);
    });
  });
});
