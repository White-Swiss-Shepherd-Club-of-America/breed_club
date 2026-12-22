/**
 * Genetics routes: a dog's DNA.
 *
 * - GET    /marker-lists/:checksum — does the server have this marker list?
 * - POST   /dogs/:id/dna           — upload or replace (owner, admin)
 * - GET    /dogs/:id               — status and figures (owner, genetics:view_all)
 * - PATCH  /dogs/:id/consent       — change the research choice (owner, admin)
 * - GET    /dogs/:id/original      — download the file (owner, admin)
 * - DELETE /dogs/:id               — remove the DNA (owner, admin)
 * - GET    /parentage              — listed parents the DNA disagrees with (genetics:view_all)
 * - GET    /parentage/:id/fits     — dogs that could be that parent instead (genetics:view_all)
 * - PATCH  /parentage/:id          — record the club's review (genetics:view_all)
 *
 * To anyone without the access a route needs, a dog looks like one that does not
 * exist. Access is checked before the request body or any DNA table is read.
 */
import { Hono, type Context } from "hono";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { AuthContext } from "@breed-club/shared";
import type { Env } from "../lib/types.js";
import type { Database } from "../db/client.js";
import { requireLevel, requirePermission } from "../middleware/rbac.js";
import { dogGeneticResults, dogGenotypes, dogs, geneticMarkerLists } from "../db/schema.js";
import { badRequest, notFound } from "../lib/errors.js";
import { logDnaEvent, type AuditChange, type DnaAction } from "../lib/audit.js";
import {
  canManageDogGenetics,
  canViewDogGenetics,
  ownsDogGenetics,
} from "../lib/genetics/access.js";
import { checkUpload } from "../lib/genetics/check-upload.js";
import { storeUpload } from "../lib/genetics/upload.js";
import { deleteDogDna } from "../lib/genetics/store.js";
import {
  findFits,
  getParentStatuses,
  listParentChecks,
  reviewParentCheck,
  runNeededParentChecks,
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

/** Above the largest honest upload: a 10 MB original and a million markers. */
const MAX_REQUEST_BYTES = 40 * 1024 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const consentSchema = z.object({ researchConsent: z.boolean() });
const reviewSchema = z.object({
  outcome: z.enum(["wrong_file", "wrong_pedigree", "unresolved"]).nullable(),
  note: z.string().trim().max(2000).optional(),
});
/** Dogs whose parents one request may compare, to stay within the CPU budget. */
const CHECKS_PER_REQUEST = 5;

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

/** Brings parent checks up to date. A failure never fails the request. */
const checkParents = (c: AppContext, dogId?: string) =>
  runNeededParentChecks(c.get("db"), c.get("clubId"), {
    dogId,
    limit: CHECKS_PER_REQUEST,
  }).catch((err) => console.error("parent checks failed", err));

const log = (c: AppContext, dogId: string, action: DnaAction, changes: AuditChange[] = []) =>
  logDnaEvent(c.get("db"), {
    clubId: c.get("clubId"),
    dogId,
    memberId: c.get("auth")!.memberId!,
    action,
    changes,
  });

async function view(c: AppContext, dogId: string, canManage: boolean) {
  const [row] = await c
    .get("db")
    .select({
      sampleNumber: dogGenotypes.sample_number,
      uploadedAt: dogGenotypes.consented_at,
      researchConsent: dogGenotypes.research_consent,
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
    .where(eq(dogGenotypes.dog_id, dogId));

  return c.json({
    hasDna: !!row,
    canManage,
    sampleNumber: row?.sampleNumber ?? null,
    lab: row?.lab ?? null,
    markerCount: row?.markerCount ?? null,
    uploadedAt: row?.uploadedAt ?? null,
    researchConsent: row?.researchConsent ?? false,
    figures: row?.figures ?? null,
    percentiles: null,
    placement: null,
    parents: await getParentStatuses(c.get("db"), dogId),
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

  if (Number(c.req.header("Content-Length") ?? 0) > MAX_REQUEST_BYTES) {
    throw badRequest("Upload too large");
  }
  const form = await c.req.formData().catch(() => {
    throw badRequest("Expected a multipart form");
  });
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
  const review = reviewSchema.parse(body);
  await reviewParentCheck(c.get("db"), c.get("clubId"), c.get("auth")!.memberId!, id, review);
  return c.json({ id, outcome: review.outcome });
});

export { geneticsRoutes };
