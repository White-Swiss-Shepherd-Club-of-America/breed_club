/**
 * Checking a dog's listed sire and dam against DNA.
 *
 * sire_id and dam_id are written in many places, so nothing is hooked into those
 * writes. Instead a stored check counts only while it is current (see
 * currentCheck), every read applies that, and missing checks are computed on
 * demand and hourly.
 */
import { and, asc, eq, inArray, or, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  compareDogs,
  parentVerdict,
  TRIO_LIMIT_PCT,
  trioMismatchPct,
  unpack,
  type ParentVerdict,
} from "@breed-club/shared/genetics";
import type { Database } from "../../db/client.js";
import { dogGenotypes, dogs, geneticMarkerLists, parentageChecks } from "../../db/schema.js";
import { ApiError, notFound } from "../errors.js";
import { shuffle } from "./shuffle.js";
import { FINGERPRINT_MARKERS, loadLocations } from "./store.js";

export type Role = "sire" | "dam";
export type Outcome = "wrong_file" | "wrong_pedigree" | "unresolved";

export interface ParentStatus {
  role: Role;
  parentName: string;
  status: ParentVerdict | "no_dna" | "pending";
  outcome: string | null;
}

const MAX_FIT_CANDIDATES = 10;
/** A candidate may show this many of the 512 fingerprint markers opposite to the pup's. */
const MAX_FINGERPRINT_OPPOSITE = 3;
/** Shared letters at which two files are taken to be the same dog's. */
const DUPLICATE_SHARED_PCT = 98;

interface Dna {
  hash: string;
  coreListId: string;
}

interface Listed {
  role: Role;
  id: string;
  name: string;
  dna: Dna | null;
}

type Check = typeof parentageChecks.$inferSelect;

/** A dog with DNA, its listed parents and every check stored for it. */
interface Child {
  id: string;
  name: string;
  born: string | null;
  dna: Dna;
  parents: Listed[];
  checks: Check[];
}

async function loadChildren(db: Database, where: SQL | undefined): Promise<Child[]> {
  const sire = alias(dogs, "sire");
  const dam = alias(dogs, "dam");
  const own = alias(dogGenotypes, "own_dna");
  const sireDna = alias(dogGenotypes, "sire_dna");
  const damDna = alias(dogGenotypes, "dam_dna");
  const rows = await db
    .select({
      id: dogs.id,
      name: dogs.registered_name,
      born: dogs.date_of_birth,
      hash: own.genotype_hash,
      coreListId: own.core_list_id,
      sireId: sire.id,
      sireName: sire.registered_name,
      sireHash: sireDna.genotype_hash,
      sireCore: sireDna.core_list_id,
      damId: dam.id,
      damName: dam.registered_name,
      damHash: damDna.genotype_hash,
      damCore: damDna.core_list_id,
    })
    .from(dogs)
    .innerJoin(own, eq(own.dog_id, dogs.id))
    // A parent recorded in another club is treated as not listed.
    .leftJoin(sire, and(eq(sire.id, dogs.sire_id), eq(sire.club_id, dogs.club_id)))
    .leftJoin(sireDna, eq(sireDna.dog_id, sire.id))
    .leftJoin(dam, and(eq(dam.id, dogs.dam_id), eq(dam.club_id, dogs.club_id)))
    .leftJoin(damDna, eq(damDna.dog_id, dam.id))
    .where(where)
    .orderBy(asc(dogs.id));
  if (!rows.length) return [];

  const checks = await db
    .select()
    .from(parentageChecks)
    .where(
      inArray(
        parentageChecks.dog_id,
        rows.map((row) => row.id)
      )
    );

  const listed = (
    role: Role,
    id: string | null,
    name: string | null,
    hash: string | null,
    coreListId: string | null
  ): Listed[] =>
    id ? [{ role, id, name: name!, dna: hash ? { hash, coreListId: coreListId! } : null }] : [];

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    born: row.born,
    dna: { hash: row.hash, coreListId: row.coreListId },
    parents: [
      ...listed("sire", row.sireId, row.sireName, row.sireHash, row.sireCore),
      ...listed("dam", row.damId, row.damName, row.damHash, row.damCore),
    ],
    checks: checks.filter((check) => check.dog_id === row.id),
  }));
}

const comparable = (child: Child, parent: Listed) =>
  parent.dna?.coreListId === child.dna.coreListId;

/** The trio figure needs both parents listed, each with DNA on the child's core list. */
const hasTrio = (child: Child) =>
  child.parents.length === 2 && child.parents.every((parent) => comparable(child, parent));

/** The stored check of this pair made from the genotypes both dogs have now. */
const sameGenotypes = (child: Child, parent: Listed) =>
  child.checks.find(
    (check) =>
      check.role === parent.role &&
      check.parent_id === parent.id &&
      check.dog_hash === child.dna.hash &&
      check.parent_hash === parent.dna?.hash
  );

/**
 * A verdict can depend on the other parent through the trio figure, so a check
 * made with one is current only while the other parent's check, made with the
 * same figure, still matches that parent's genotypes.
 */
function currentCheck(child: Child, parent: Listed): Check | undefined {
  const check = sameGenotypes(child, parent);
  if (!check || (check.trio_pct !== null) !== hasTrio(child)) return;
  if (check.trio_pct !== null) {
    const other = child.parents.find((p) => p !== parent)!;
    if (sameGenotypes(child, other)?.trio_pct !== check.trio_pct) return;
  }
  return check;
}

const needsCheck = (child: Child) =>
  child.parents.some((parent) => comparable(child, parent) && !currentCheck(child, parent));

/** Core genotypes unpacked once, however often one request compares them. */
export class GenotypeCache {
  private dogs = new Map<string, Dna & { codes: Uint8Array }>();
  private lists = new Map<string, Uint8Array>();

  async load(db: Database, ids: string[]): Promise<void> {
    const missing = [...new Set(ids)].filter((id) => !this.dogs.has(id));
    if (!missing.length) return;
    const rows = await db
      .select({
        id: dogGenotypes.dog_id,
        packed: dogGenotypes.core_genotypes,
        coreListId: dogGenotypes.core_list_id,
        hash: dogGenotypes.genotype_hash,
        count: geneticMarkerLists.marker_count,
      })
      .from(dogGenotypes)
      .innerJoin(geneticMarkerLists, eq(geneticMarkerLists.id, dogGenotypes.core_list_id))
      .where(inArray(dogGenotypes.dog_id, missing));
    for (const { id, packed, count, coreListId, hash } of rows) {
      this.dogs.set(id, { codes: unpack(packed, count), coreListId, hash });
    }
  }

  get(dogId: string) {
    return this.dogs.get(dogId);
  }

  /** The chromosome of each marker on a core list. */
  async chrom(db: Database, listId: string): Promise<Uint8Array> {
    let chrom = this.lists.get(listId);
    if (!chrom) this.lists.set(listId, (chrom = (await loadLocations(db, listId)).chrom));
    return chrom;
  }
}

/** Compares a dog with its listed parents and stores the result. Returns 1 if stored. */
async function checkChild(db: Database, child: Child, cache: GenotypeCache): Promise<number> {
  const dog = cache.get(child.id);
  if (!dog) return 0;
  const pairs = child.parents.flatMap((parent) => {
    const dna = cache.get(parent.id);
    return dna?.coreListId === dog.coreListId ? [{ ...parent, ...dna }] : [];
  });
  if (!pairs.length) return 0;

  const chrom = await cache.chrom(db, dog.coreListId);
  // Listed parents are in role order: sire, then dam.
  const trio =
    pairs.length === 2
      ? trioMismatchPct(dog.codes, pairs[0].codes, pairs[1].codes, chrom)
      : null;
  const results = pairs.map((pair) => {
    const comparison = compareDogs(dog.codes, pair.codes, chrom);
    return { pair, comparison, verdict: parentVerdict(comparison) };
  });
  // Each fits alone, but the two cannot both be right, or a file is mixed up.
  if (trio !== null && trio > TRIO_LIMIT_PCT && results.every((r) => r.verdict === "consistent")) {
    for (const result of results) result.verdict = "unclear";
  }

  return db.transaction(async (tx) => {
    // Uploads, deletions and other checks of these dogs take the same locks.
    await tx
      .select({ id: dogs.id })
      .from(dogs)
      .where(inArray(dogs.id, [child.id, ...pairs.map((pair) => pair.id)]))
      .orderBy(asc(dogs.id))
      .for("update");

    // Store nothing if the pedigree, a genotype or the core list changed while comparing.
    const [now] = await loadChildren(tx, eq(dogs.id, child.id));
    const unchanged =
      now &&
      now.dna.hash === dog.hash &&
      now.dna.coreListId === dog.coreListId &&
      hasTrio(now) === (trio !== null) &&
      pairs.every((pair) =>
        now.parents.some(
          (p) =>
            p.role === pair.role &&
            p.id === pair.id &&
            p.dna?.hash === pair.hash &&
            p.dna.coreListId === pair.coreListId
        )
      );
    if (!unchanged) return 0;

    for (const { pair, comparison, verdict } of results) {
      const same = and(
        eq(parentageChecks.dog_id, child.id),
        eq(parentageChecks.parent_id, pair.id),
        eq(parentageChecks.role, pair.role)
      );
      const [old] = await tx.delete(parentageChecks).where(same).returning();
      // A review stands while its result does. A changed result gets a new id, so
      // a review sent from a page showing the old one finds nothing.
      const kept =
        old &&
        old.dog_hash === dog.hash &&
        old.parent_hash === pair.hash &&
        old.verdict === verdict;
      await tx.insert(parentageChecks).values({
        ...(kept
          ? {
              id: old.id,
              outcome: old.outcome,
              note: old.note,
              reviewed_by: old.reviewed_by,
              reviewed_at: old.reviewed_at,
              created_at: old.created_at,
            }
          : {}),
        dog_id: child.id,
        parent_id: pair.id,
        role: pair.role,
        dog_hash: dog.hash,
        parent_hash: pair.hash,
        compared: comparison.compared,
        opposite_pct: comparison.oppositePct,
        trio_pct: trio,
        verdict,
      });
    }
    return 1;
  });
}

/**
 * Computes missing checks for up to `limit` dogs, both parents of a dog together.
 * With `dogId`, covers that dog (first) and the dogs listing it as a parent.
 * With `approvedOnly`, leaves out dogs the club has not approved.
 * Returns how many dogs were checked.
 */
export async function runNeededParentChecks(
  db: Database,
  clubId: string,
  opts: { dogId?: string; limit: number; approvedOnly?: boolean; genotypes?: GenotypeCache }
): Promise<number> {
  const { dogId, limit, approvedOnly, genotypes = new GenotypeCache() } = opts;
  const children = await loadChildren(
    db,
    and(
      eq(dogs.club_id, clubId),
      dogId ? or(eq(dogs.id, dogId), eq(dogs.sire_id, dogId), eq(dogs.dam_id, dogId)) : undefined,
      approvedOnly ? eq(dogs.status, "approved") : undefined
    )
  );
  // In random order, so that dogs whose check always fails cannot use up every run.
  const needed = shuffle(children.filter(needsCheck))
    .sort((a, b) => Number(b.id === dogId) - Number(a.id === dogId))
    .slice(0, limit);

  await genotypes.load(
    db,
    needed.flatMap((child) => [child.id, ...child.parents.map((p) => p.id)])
  );
  let checked = 0;
  for (const child of needed) {
    try {
      checked += await checkChild(db, child, genotypes);
    } catch (err) {
      console.error(`parent check failed for dog ${child.id}`, err);
    }
  }
  return checked;
}

/** What a dog's owner may know about its listed parents. Empty without DNA for the dog. */
export async function getParentStatuses(db: Database, dogId: string): Promise<ParentStatus[]> {
  const [child] = await loadChildren(db, eq(dogs.id, dogId));
  if (!child) return [];
  return child.parents.map((parent) => {
    const check = currentCheck(child, parent);
    return {
      role: parent.role,
      parentName: parent.name,
      status: !parent.dna ? "no_dna" : check ? (check.verdict as ParentVerdict) : "pending",
      outcome: check?.outcome ?? null,
    };
  });
}

export interface ListedCheck {
  id: string;
  dog: { id: string; name: string };
  parent: { id: string; name: string };
  role: Role;
  verdict: ParentVerdict;
  oppositePct: number;
  trioPct: number | null;
  outcome: string | null;
  note: string | null;
}

/** Current checks the club should look at, mismatches first. */
export async function listParentChecks(db: Database, clubId: string): Promise<ListedCheck[]> {
  const flagged = db
    .select({ id: parentageChecks.dog_id })
    .from(parentageChecks)
    .where(inArray(parentageChecks.verdict, ["mismatch", "unclear"]));
  const children = await loadChildren(db, and(eq(dogs.club_id, clubId), inArray(dogs.id, flagged)));

  const listed = children.flatMap((child) =>
    child.parents.flatMap((parent): ListedCheck[] => {
      const row = currentCheck(child, parent);
      if (!row || (row.verdict !== "mismatch" && row.verdict !== "unclear")) return [];
      return [
        {
          id: row.id,
          dog: { id: child.id, name: child.name },
          parent: { id: parent.id, name: parent.name },
          role: parent.role,
          verdict: row.verdict,
          oppositePct: row.opposite_pct,
          trioPct: row.trio_pct,
          outcome: row.outcome,
          note: row.note,
        },
      ];
    })
  );
  const rank = (check: ListedCheck) => (check.verdict === "mismatch" ? 0 : 1);
  return listed.sort((a, b) => rank(a) - rank(b) || a.dog.name.localeCompare(b.dog.name));
}

/** The pair behind a current check of this club's dog, or 404. */
async function findCurrent(db: Database, clubId: string, checkId: string) {
  const [row] = await db
    .select({ dogId: parentageChecks.dog_id })
    .from(parentageChecks)
    .where(eq(parentageChecks.id, checkId));
  const [child] = row
    ? await loadChildren(db, and(eq(dogs.id, row.dogId), eq(dogs.club_id, clubId)))
    : [];
  for (const parent of child?.parents ?? []) {
    const check = currentCheck(child, parent);
    if (check?.id === checkId) return { child, parent, check };
  }
  throw notFound("Parent check");
}

/**
 * Dogs whose DNA could be the parent instead of the one listed. Fingerprints
 * narrow the club down; a full comparison confirms each one. One check at a time,
 * as each candidate costs a full comparison.
 */
export async function findFits(
  db: Database,
  clubId: string,
  checkId: string
): Promise<{ id: string; name: string }[]> {
  const { child, parent } = await findCurrent(db, clubId, checkId);
  const pool = await db
    .select({
      id: dogs.id,
      name: dogs.registered_name,
      sex: dogs.sex,
      born: dogs.date_of_birth,
      sireId: dogs.sire_id,
      damId: dogs.dam_id,
      fingerprint: dogGenotypes.fingerprint,
    })
    .from(dogGenotypes)
    .innerJoin(dogs, eq(dogs.id, dogGenotypes.dog_id))
    .where(and(eq(dogs.club_id, clubId), eq(dogGenotypes.core_list_id, child.dna.coreListId)));

  const own = pool.find((dog) => dog.id === child.id);
  // Its DNA was removed or moved to another list since the check was read.
  if (!own) return [];
  const mine = unpack(own.fingerprint, FINGERPRINT_MARKERS);
  // Fingerprints hold autosomal markers only, so any autosome number will do.
  const autosomal = new Uint8Array(FINGERPRINT_MARKERS).fill(1);
  const listed = new Set(child.parents.map((p) => p.id));
  const wrongSex = parent.role === "sire" ? "female" : "male";

  const candidates = pool
    .flatMap((dog) => {
      if (dog.id === child.id || listed.has(dog.id)) return [];
      if (dog.sireId === child.id || dog.damId === child.id) return [];
      if (dog.sex === wrongSex) return [];
      if (dog.born && child.born && dog.born >= child.born) return [];
      const theirs = unpack(dog.fingerprint, FINGERPRINT_MARKERS);
      const { compared, sharedPct, oppositePct } = compareDogs(mine, theirs, autosomal);
      const opposite = Math.round((oppositePct * compared) / 100);
      if (opposite > MAX_FINGERPRINT_OPPOSITE || sharedPct >= DUPLICATE_SHARED_PCT) return [];
      return [{ id: dog.id, name: dog.name, opposite }];
    })
    .sort((a, b) => a.opposite - b.opposite)
    .slice(0, MAX_FIT_CANDIDATES);
  if (!candidates.length) return [];

  const cache = new GenotypeCache();
  await cache.load(db, [child.id, ...candidates.map((c) => c.id)]);
  const dna = cache.get(child.id);
  if (!dna) return [];
  const chrom = await cache.chrom(db, dna.coreListId);
  return candidates.flatMap(({ id, name }) => {
    const theirs = cache.get(id);
    if (theirs?.coreListId !== dna.coreListId) return [];
    const comparison = compareDogs(dna.codes, theirs.codes, chrom);
    const fits =
      parentVerdict(comparison) === "consistent" && comparison.sharedPct < DUPLICATE_SHARED_PCT;
    return fits ? [{ id, name }] : [];
  });
}

/** A field a reviewer changed, and the value they changed it from. */
export interface ReviewChanges {
  outcome?: { from: Outcome | null; to: Outcome | null };
  /** "" is no note. */
  note?: { from: string; to: string };
}

/**
 * Records, changes or (with a null outcome) reopens the review of a current check,
 * unless someone else has changed one of those fields since the reviewer saw it.
 * Returns the outcome now stored.
 */
export async function reviewParentCheck(
  db: Database,
  clubId: string,
  memberId: string,
  checkId: string,
  { outcome, note }: ReviewChanges
): Promise<string | null> {
  return db.transaction(async (tx) => {
    // Recomputing and other reviews take the dog's lock too, so the check cannot
    // be rewritten between being read and being updated.
    const [row] = await tx
      .select({ dogId: parentageChecks.dog_id })
      .from(parentageChecks)
      .where(eq(parentageChecks.id, checkId));
    if (row) {
      await tx.select({ id: dogs.id }).from(dogs).where(eq(dogs.id, row.dogId)).for("update");
    }
    const { check } = await findCurrent(tx, clubId, checkId);
    if (
      (outcome && outcome.from !== check.outcome) ||
      (note && note.from !== (check.note ?? ""))
    ) {
      throw new ApiError(409, "REVIEW_CHANGED", "Someone else has changed this check");
    }
    await tx
      .update(parentageChecks)
      .set({
        ...(outcome && {
          outcome: outcome.to,
          reviewed_by: outcome.to ? memberId : null,
          reviewed_at: outcome.to ? new Date() : null,
        }),
        ...(note && { note: note.to || null }),
      })
      .where(eq(parentageChecks.id, checkId));
    return outcome ? outcome.to : check.outcome;
  });
}
