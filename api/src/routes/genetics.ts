/**
 * Genetics routes: a dog's DNA.
 *
 * - GET    /marker-lists/:checksum — does the server have this marker list?
 * - POST   /dogs/:id/dna           — upload or replace (owner, admin)
 * - GET    /dogs/:id               — status and figures (owner, genetics:view_all)
 * - GET    /map?dog=               — the diversity map's points (research:access)
 * - GET    /compare?a=&b=          — how alike two dogs are (owner of both, genetics:view_all)
 * - PATCH  /dogs/:id/consent       — change the research choice (owner, admin)
 * - GET    /dogs/:id/original      — download the file (owner, admin)
 * - DELETE /dogs/:id               — remove the DNA (owner, admin)
 * - GET    /parentage              — listed parents the DNA disagrees with (genetics:view_all)
 * - GET    /parentage/:id/fits     — dogs that could be that parent instead (genetics:view_all)
 * - PATCH  /parentage/:id          — record the club's review (genetics:view_all)
 *
 * To anyone without the access a route needs, a dog looks like one that does not
 * exist. Access is checked before the request body or any DNA table is read.
 *
 * A listed parent's result waits for the club's approval of the dog: until then its
 * submitter can change the listed parents and would learn about one dog after another.
 *
 * On the map, a dog the viewer may not see is a bare point: no name, id or anything
 * else that tells it from the others, in an order that changes with every request.
 */
import { Hono, type Context } from "hono";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { hasPermission, type AuthContext } from "@breed-club/shared";
import {
  compareDogs,
  percentileOf,
  REVIEW_NOTE_MAX,
} from "@breed-club/shared/genetics";
import type { Env } from "../lib/types.js";
import type { Database } from "../db/client.js";
import { requireLevel, requirePermission } from "../middleware/rbac.js";
import {
  dogGeneticResults,
  dogGenotypes,
  dogs,
  geneticMaps,
  geneticMarkerLists,
} from "../db/schema.js";
import { ApiError, badRequest, notFound } from "../lib/errors.js";
import { logDnaEvent, type AuditChange, type DnaAction } from "../lib/audit.js";
import {
  canManageDogGenetics,
  canViewDogGenetics,
  ownsDogGenetics,
} from "../lib/genetics/access.js";
import { checkUpload } from "../lib/genetics/check-upload.js";
import { storeUpload } from "../lib/genetics/upload.js";
import { deleteDogDna, loadChromosomes, loadGenotype } from "../lib/genetics/store.js";
import { shuffle } from "../lib/genetics/shuffle.js";
import {
  findFits,
  getParentStatuses,
  listParentChecks,
  reviewParentCheck,
  runNeededParentChecks,
  type ReviewChanges,
} from "../lib/genetics/parentage.js";

type AppContext = Context<{
  Bindings: Env;
  Variables: {
    clubId: string;
    db: Database;
    clerkUserId: string | null;
    auth: AuthContext | null;
  };
}>;

/** Room for a 10 MB original and 300,000 markers with names of up to about 13 letters. */
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const consentSchema = z.object({ researchConsent: z.boolean() });
const outcomeSchema = z.enum(["wrong_file", "wrong_pedigree", "unresolved"]).nullable();
/** Only what the reviewer changed, each field with the value it was changed from. */
const reviewSchema = z
  .object({
    outcome: outcomeSchema.optional(),
    previousOutcome: outcomeSchema.optional(),
    note: z.string().trim().max(REVIEW_NOTE_MAX).optional(),
    previousNote: z.string().max(REVIEW_NOTE_MAX).nullable().optional(),
  })
  .refine(
    (r) =>
      (r.outcome === undefined) === (r.previousOutcome === undefined) &&
      (r.note === undefined) === (r.previousNote === undefined),
    "Send each changed field with the value it was changed from"
  );
/** Dogs whose parents one request may compare, to stay within the CPU budget. */
const CHECKS_PER_REQUEST = 5;
/** The founders a map needs before it is more than preliminary practice. */
const MAP_TARGET = 30;

/** A dot on the map. `id` and `name` only for a dog the viewer may see. */
type MapPoint = {
  x: number;
  y: number;
  z: number;
  kind: "focus" | "mine" | "other";
  id?: string;
  name?: string;
};

const geneticsRoutes = new Hono<{
  Bindings: Env;
  Variables: AppContext["var"];
}>();

/** The dog, if the viewer has the access asked for. Otherwise 404, whatever the reason. */
async function dogFor(c: AppContext, allowed: typeof canViewDogGenetics) {
  const auth = c.get("auth")!;
  const id = c.req.param("id")!;
  const [dog] = UUID.test(id)
    ? await c
        .get("db")
        .select({ id: dogs.id, owner_id: dogs.owner_id })
        .from(dogs)
        .where(and(eq(dogs.id, id), eq(dogs.club_id, c.get("clubId"))))
    : [];
  if (!dog || !allowed(auth, dog)) throw notFound("Dog");
  return { auth, dog };
}

/** The club's active map. */
const isActiveMap = (c: AppContext) =>
  and(eq(geneticMaps.club_id, c.get("clubId")), eq(geneticMaps.is_active, true));

/** One part of a map file, without reading the rest of it. */
const fromMapFile = <T>(path: string) => sql<T>`${geneticMaps.contents} #> ${path}::text[]`;

/** Where a dog is on this map, if it is on it. A position from another map does not count. */
function positionOn(
  map: { id: string } | undefined,
  dog: { mapId: string | null; x: number | null; y: number | null; z: number | null }
) {
  const { mapId, x, y, z } = dog;
  if (!map || mapId !== map.id || x === null || y === null || z === null) return null;
  return { x, y, z };
}

/** Where a dog is stored, as positionOn reads it. */
const storedPosition = {
  mapId: dogGeneticResults.map_id,
  x: dogGeneticResults.x,
  y: dogGeneticResults.y,
  z: dogGeneticResults.z,
};

/**
 * The listed parents as this viewer may hear of them. While the dog is not
 * approved, every one reads as not yet checked, unless the viewer sees all dogs.
 */
async function parentsFor(c: AppContext, dogId: string, approved: boolean) {
  const parents = await getParentStatuses(c.get("db"), dogId);
  if (approved || hasPermission(c.get("auth")!, "genetics:view_all")) return parents;
  return parents.map((parent) => ({ ...parent, status: "pending" as const, outcome: null }));
}

/**
 * Brings parent checks up to date. A failure never fails the request. Unless the
 * viewer sees all dogs, only approved dogs have their parents checked: otherwise
 * the time taken would tell, of any dog listed for a new one, whether it has DNA.
 */
const checkParents = (c: AppContext, dogId?: string) =>
  runNeededParentChecks(c.get("db"), c.get("clubId"), {
    dogId,
    limit: CHECKS_PER_REQUEST,
    approvedOnly: !hasPermission(c.get("auth")!, "genetics:view_all"),
  }).catch((err) => console.error("parent checks failed", err));

const log = (c: AppContext, dogId: string, action: DnaAction, changes: AuditChange[] = []) =>
  logDnaEvent(c.get("db"), {
    clubId: c.get("clubId"),
    dogId,
    memberId: c.get("auth")!.memberId!,
    action,
    changes,
  });

/**
 * The multipart body, read no further than the size limit, whatever
 * Content-Length says or if there is none.
 */
async function readForm(c: AppContext): Promise<FormData> {
  const tooLarge = () => badRequest("Upload too large");
  if (Number(c.req.header("Content-Length") ?? 0) > MAX_REQUEST_BYTES) throw tooLarge();
  const chunks: Uint8Array[] = [];
  const reader = c.req.raw.body?.getReader();
  for (let size = 0; reader; ) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_REQUEST_BYTES) throw tooLarge();
    chunks.push(value);
  }
  const headers = { "Content-Type": c.req.header("Content-Type") ?? "" };
  return new Response(new Blob(chunks as BlobPart[]), { headers }).formData().catch(() => {
    throw badRequest("Expected a multipart form");
  });
}

async function view(c: AppContext, dogId: string, canManage: boolean) {
  const [row] = await c
    .get("db")
    .select({
      sampleNumber: dogGenotypes.sample_number,
      uploadedAt: dogGenotypes.consented_at,
      researchConsent: dogGenotypes.research_consent,
      status: dogs.status,
      position: storedPosition,
      lab: geneticMarkerLists.lab,
      markerCount: geneticMarkerLists.marker_count,
      figures: {
        callRate: dogGeneticResults.call_rate,
        heterozygosity: dogGeneticResults.heterozygosity,
        froh: dogGeneticResults.froh,
        xHeterozygosity: dogGeneticResults.x_heterozygosity,
        yCallRate: dogGeneticResults.y_call_rate,
      },
    })
    .from(dogGenotypes)
    .innerJoin(geneticMarkerLists, eq(geneticMarkerLists.id, dogGenotypes.marker_list_id))
    .innerJoin(dogGeneticResults, eq(dogGeneticResults.dog_id, dogGenotypes.dog_id))
    .innerJoin(dogs, eq(dogs.id, dogGenotypes.dog_id))
    .where(eq(dogGenotypes.dog_id, dogId));

  const [map] = row
    ? await c
        .get("db")
        .select({
          id: geneticMaps.id,
          label: geneticMaps.label,
          preliminary: geneticMaps.is_preliminary,
          froh: fromMapFile<number[]>("{percentiles,froh}"),
          heterozygosity: fromMapFile<number[]>("{percentiles,heterozygosity}"),
        })
        .from(geneticMaps)
        .where(isActiveMap(c))
    : [];
  const approved = row?.status === "approved";
  // Said only of a dog the map page will show.
  const onMap = approved && positionOn(map, row.position);

  return c.json({
    hasDna: !!row,
    canManage,
    sampleNumber: row?.sampleNumber ?? null,
    lab: row?.lab ?? null,
    markerCount: row?.markerCount ?? null,
    uploadedAt: row?.uploadedAt ?? null,
    researchConsent: row?.researchConsent ?? false,
    figures: row?.figures ?? null,
    percentiles:
      row && map
        ? {
            froh: percentileOf(map.froh, row.figures.froh),
            heterozygosity: percentileOf(map.heterozygosity, row.figures.heterozygosity),
            preliminary: map.preliminary,
          }
        : null,
    placement: onMap ? { mapLabel: map.label, preliminary: map.preliminary } : null,
    parents: await parentsFor(c, dogId, approved),
  });
}

geneticsRoutes.get("/marker-lists/:checksum", requireLevel(10), async (c) => {
  const [list] = await c
    .get("db")
    .select({ id: geneticMarkerLists.id })
    .from(geneticMarkerLists)
    .where(eq(geneticMarkerLists.checksum, c.req.param("checksum")));
  return c.json({ known: !!list });
});

geneticsRoutes.post("/dogs/:id/dna", requireLevel(10), async (c) => {
  const { auth, dog } = await dogFor(c, canManageDogGenetics);

  const form = await readForm(c);
  const db = c.get("db");
  const warnings = await storeUpload(
    { env: c.env, db, auth, clubId: c.get("clubId"), dogId: dog.id },
    await checkUpload(db, form, dog.id)
  );
  await checkParents(c, dog.id);
  return c.json({ warnings }, 201);
});

geneticsRoutes.get("/dogs/:id", requireLevel(10), async (c) => {
  const { auth, dog } = await dogFor(c, canViewDogGenetics);
  await checkParents(c, dog.id);
  return view(c, dog.id, canManageDogGenetics(auth, dog));
});

geneticsRoutes.get("/map", requirePermission("research:access"), async (c) => {
  const auth = c.get("auth")!;
  const db = c.get("db");
  const [map] = await db
    .select({
      id: geneticMaps.id,
      label: geneticMaps.label,
      version: geneticMaps.version,
      preliminary: geneticMaps.is_preliminary,
      founderCount: geneticMaps.founder_count,
      varianceShare: fromMapFile<number[]>("{varianceShare}"),
    })
    .from(geneticMaps)
    .where(isActiveMap(c));
  const collected = await db
    .select({
      id: dogs.id,
      name: dogs.registered_name,
      owner_id: dogs.owner_id,
      position: storedPosition,
    })
    .from(dogGenotypes)
    .innerJoin(dogs, eq(dogs.id, dogGenotypes.dog_id))
    .innerJoin(dogGeneticResults, eq(dogGeneticResults.dog_id, dogGenotypes.dog_id))
    .where(and(eq(dogs.club_id, c.get("clubId")), eq(dogs.status, "approved")));

  // Only ever matched against the dogs on the map, so that a ?dog= which is no such
  // dog, or not the viewer's to see, changes nothing.
  const asked = c.req.query("dog")?.toLowerCase();
  const rounded = (v: number) => Math.round(v * 1e4) / 1e4;
  const points = collected.flatMap((dog): MapPoint[] => {
    const at = positionOn(map, dog.position);
    if (!at) return [];
    const point = { x: rounded(at.x), y: rounded(at.y), z: rounded(at.z) };
    // Whoever may see a dog's DNA may know which point it is.
    if (!canViewDogGenetics(auth, dog)) return [{ ...point, kind: "other" }];
    const kind = dog.id === asked ? "focus" : ownsDogGenetics(auth, dog) ? "mine" : "other";
    return [{ ...point, kind, id: dog.id, name: dog.name }];
  });

  return c.json({
    map: map
      ? {
          label: map.label,
          version: map.version,
          preliminary: map.preliminary,
          founderCount: map.founderCount,
          varianceShare: map.varianceShare,
        }
      : null,
    collected: collected.length,
    target: MAP_TARGET,
    waiting: map ? collected.length - points.length : 0,
    points: shuffle(points),
  });
});

geneticsRoutes.get("/compare", requireLevel(10), async (c) => {
  const auth = c.get("auth")!;
  const db = c.get("db");
  const asked = [c.req.query("a"), c.req.query("b")].map((id) =>
    id && UUID.test(id) ? id.toLowerCase() : null
  );
  // Both in one query, and one answer for any failure, so neither is singled out.
  const found = await db
    .select({ id: dogs.id, owner_id: dogs.owner_id })
    .from(dogs)
    .where(
      and(
        eq(dogs.club_id, c.get("clubId")),
        inArray(
          dogs.id,
          asked.filter((id) => id !== null)
        )
      )
    );
  const [a, b] = asked.map((id) => {
    const dog = found.find((d) => d.id === id);
    if (!dog || !canViewDogGenetics(auth, dog)) throw notFound("Dog");
    return dog.id;
  });
  if (a === b) throw badRequest("Choose two different dogs");

  const first = await loadGenotype(db, a);
  const second = await loadGenotype(db, b);
  if (!first || !second) throw new ApiError(409, "NO_DNA", "This dog has no DNA on file.");
  // One of them is still waiting to be moved to the current core markers.
  if (first.coreListId !== second.coreListId) {
    return c.json({ sharedPct: null, percentile: null, comparable: false });
  }
  const chrom = await loadChromosomes(db, first.coreListId);
  const { sharedPct } = compareDogs(first.codes, second.codes, chrom);
  const [map] = await db
    .select({ shared: fromMapFile<number[]>("{percentiles,shared}") })
    .from(geneticMaps)
    .where(isActiveMap(c));
  return c.json({
    sharedPct,
    percentile: map ? percentileOf(map.shared, sharedPct) : null,
    comparable: true,
  });
});

geneticsRoutes.patch("/dogs/:id/consent", requireLevel(10), async (c) => {
  const { dog } = await dogFor(c, canManageDogGenetics);
  const body = await c.req.json().catch(() => {
    throw badRequest("Expected JSON");
  });
  const { researchConsent } = consentSchema.parse(body);

  const db = c.get("db");
  const [before] = await db
    .select({ researchConsent: dogGenotypes.research_consent })
    .from(dogGenotypes)
    .where(eq(dogGenotypes.dog_id, dog.id));
  if (!before) throw notFound("DNA");

  await db
    .update(dogGenotypes)
    .set({ research_consent: researchConsent, updated_at: new Date() })
    .where(eq(dogGenotypes.dog_id, dog.id));
  await log(c, dog.id, "dna_consent", [
    { field: "research_consent", old: before.researchConsent, new: researchConsent },
  ]);
  return view(c, dog.id, true);
});

geneticsRoutes.get("/dogs/:id/original", requireLevel(10), async (c) => {
  const { auth, dog } = await dogFor(c, canManageDogGenetics);
  const [row] = await c
    .get("db")
    .select({ key: dogGenotypes.original_key, sampleNumber: dogGenotypes.sample_number })
    .from(dogGenotypes)
    .where(eq(dogGenotypes.dog_id, dog.id));
  const object = row && (await c.env.CERTIFICATES_BUCKET.get(row.key));
  if (!object) throw notFound("DNA file");

  if (!ownsDogGenetics(auth, dog)) await log(c, dog.id, "dna_download");

  // The sample number came from the uploader, so only a plain one goes in a header.
  const stem = /^[A-Za-z0-9_-]+$/.test(row.sampleNumber ?? "") ? row.sampleNumber : dog.id;
  const ext = object.customMetadata?.ext === "zip" ? "zip" : "tped";
  return new Response(object.body, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${stem}.${ext}"`,
      "X-Content-Type-Options": "nosniff",
    },
  });
});

geneticsRoutes.delete("/dogs/:id", requireLevel(10), async (c) => {
  const { auth, dog } = await dogFor(c, canManageDogGenetics);
  // Runs even without a row, to sweep up any file a failed replacement left.
  await deleteDogDna(c.env, c.get("db"), dog.id, async (tx, current, hadDna) => {
    // The dog may have been sold while this request waited for its lock.
    if (!current || !canManageDogGenetics(auth, current)) throw notFound("Dog");
    if (!hadDna) return;
    await logDnaEvent(tx, {
      clubId: c.get("clubId"),
      dogId: dog.id,
      memberId: auth.memberId!,
      action: "dna_delete",
    });
  });
  return c.body(null, 204);
});

geneticsRoutes.get("/parentage", requirePermission("genetics:view_all"), async (c) => {
  await checkParents(c);
  return c.json({ checks: await listParentChecks(c.get("db"), c.get("clubId")) });
});

/** A check id from the path, if it could be one. */
const checkId = (c: AppContext) => {
  const id = c.req.param("id")!;
  if (!UUID.test(id)) throw notFound("Parent check");
  return id;
};

geneticsRoutes.get("/parentage/:id/fits", requirePermission("genetics:view_all"), async (c) => {
  return c.json({ fits: await findFits(c.get("db"), c.get("clubId"), checkId(c)) });
});

geneticsRoutes.patch("/parentage/:id", requirePermission("genetics:view_all"), async (c) => {
  const id = checkId(c);
  const body = await c.req.json().catch(() => {
    throw badRequest("Expected JSON");
  });
  const { outcome, previousOutcome, note, previousNote } = reviewSchema.parse(body);
  const changes: ReviewChanges = {};
  if (outcome !== undefined && outcome !== previousOutcome) {
    changes.outcome = { from: previousOutcome!, to: outcome };
  }
  if (note !== undefined && note !== (previousNote ?? "")) {
    changes.note = { from: previousNote ?? "", to: note };
  }
  if (!changes.outcome && !changes.note) throw badRequest("Nothing to change");
  const stored = await reviewParentCheck(
    c.get("db"),
    c.get("clubId"),
    c.get("auth")!.memberId!,
    id,
    changes
  );
  return c.json({ id, outcome: stored });
});

export { geneticsRoutes };
