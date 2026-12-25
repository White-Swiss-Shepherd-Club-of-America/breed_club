/** Stores a checked upload and reports anything the uploader should look at again. */
import { and, eq, ne } from "drizzle-orm";
import { hasPermission, type AuthContext } from "@breed-club/shared";
import {
  computeFigures,
  CONSENT_VERSION,
  dnaSex,
  pack,
  unpack,
  type Figures,
} from "@breed-club/shared/genetics";
import type { Database } from "../../db/client.js";
import { dogGeneticResults, dogGenotypes, dogs, geneticMarkerLists } from "../../db/schema.js";
import { logDnaEvent } from "../audit.js";
import { notFound } from "../errors.js";
import type { Env } from "../types.js";
import { canManageDogGenetics } from "./access.js";
import type { CheckedUpload } from "./check-upload.js";
import { placeUpload } from "./placement.js";
import {
  deleteDnaFiles,
  dnaPrefix,
  makeFingerprint,
  rebuildCore,
  resultValues,
} from "./store.js";

export interface Warning {
  code: "DUPLICATE" | "SEX_MISMATCH";
  message: string;
  dogName?: string;
}

/** Share of readable fingerprint markers that two copies of one dog's DNA agree on. */
const DUPLICATE_SHARE = 0.98;
/**
 * Fingerprint markers that must be readable in both. Without a floor, a file with
 * all but a few blanked would reveal other dogs' genotypes a marker at a time.
 */
const MIN_READABLE = 400;

interface Target {
  env: Pick<Env, "CERTIFICATES_BUCKET">;
  db: Database;
  auth: AuthContext;
  clubId: string;
  dogId: string;
}

async function findDuplicate(
  { db, auth, clubId, dogId }: Target,
  coreListId: string,
  fingerprint: Uint8Array
): Promise<Warning | null> {
  const others = await db
    .select({ fingerprint: dogGenotypes.fingerprint, name: dogs.registered_name })
    .from(dogGenotypes)
    .innerJoin(dogs, eq(dogs.id, dogGenotypes.dog_id))
    .where(
      and(
        eq(dogs.club_id, clubId),
        eq(dogGenotypes.core_list_id, coreListId),
        ne(dogGenotypes.dog_id, dogId)
      )
    );

  const mine = unpack(fingerprint, fingerprint.length * 2);
  const match = others.find((other) => {
    const theirs = unpack(other.fingerprint, mine.length);
    let readable = 0;
    let equal = 0;
    for (let i = 0; i < mine.length; i++) {
      if (!mine[i] || !theirs[i]) continue;
      readable++;
      if (mine[i] === theirs[i]) equal++;
    }
    return readable >= MIN_READABLE && equal >= DUPLICATE_SHARE * readable;
  });
  if (!match) return null;

  return {
    code: "DUPLICATE",
    message:
      "This file is nearly the same as DNA already stored for another dog. Check that it is the right file.",
    // Only people who may see any dog's DNA learn whose it is.
    ...(hasPermission(auth, "genetics:view_all") ? { dogName: match.name } : {}),
  };
}

function sexWarning(figures: Figures, registered: string | null): Warning | null {
  const sex = dnaSex(figures);
  if (!sex || !registered || sex === registered) return null;
  return {
    code: "SEX_MISMATCH",
    message: `The DNA looks ${sex}, but this dog is registered as ${registered}. Check that it is the right file.`,
  };
}

/**
 * Leaves only the current file: the replaced one and any that an earlier failure
 * left behind. Under the dog's lock, so that no upload is half way through.
 */
const removeOtherFiles = ({ env, db, dogId }: Target) =>
  db.transaction(async (tx) => {
    await tx.select({ id: dogs.id }).from(dogs).where(eq(dogs.id, dogId)).for("update");
    const [current] = await tx
      .select({ key: dogGenotypes.original_key })
      .from(dogGenotypes)
      .where(eq(dogGenotypes.dog_id, dogId));
    await deleteDnaFiles(env, dogId, current?.key);
  });

export async function storeUpload(target: Target, upload: CheckedUpload): Promise<Warning[]> {
  const { env, db, auth, clubId, dogId } = target;
  const key = `${dnaPrefix(dogId)}${crypto.randomUUID()}`;
  const fingerprint = makeFingerprint(upload.coreCodes, upload.coreLocations.chrom);
  const figures = computeFigures(
    upload.coreCodes,
    upload.coreLocations.chrom,
    upload.coreLocations.pos
  );
  const isZip = upload.original[0] === 0x50 && upload.original[1] === 0x4b;
  let written = false;

  const saved = await db
    .transaction(async (tx) => {
      // Locking the dog makes uploads and deletions of one dog take turns.
      const [dog] = await tx
        .select({ owner_id: dogs.owner_id, sex: dogs.sex })
        .from(dogs)
        .where(and(eq(dogs.id, dogId), eq(dogs.club_id, clubId)))
        .for("update");
      // It may have been deleted or sold while the file was being checked.
      if (!dog || !canManageDogGenetics(auth, dog)) throw notFound("Dog");

      const [previous] = await tx
        .select({ key: dogGenotypes.original_key })
        .from(dogGenotypes)
        .where(eq(dogGenotypes.dog_id, dogId));

      let listId = upload.listId;
      if (upload.newList) {
        const { checksum, count, chromPos, names } = upload.newList;
        // Another upload may be adding the same list at this moment.
        await tx
          .insert(geneticMarkerLists)
          .values({ lab: "embark", checksum, marker_count: count, chrom_pos: chromPos, names })
          .onConflictDoNothing({ target: geneticMarkerLists.checksum });
        const [list] = await tx
          .select({ id: geneticMarkerLists.id })
          .from(geneticMarkerLists)
          .where(eq(geneticMarkerLists.checksum, checksum));
        listId = list.id;
      }
      const coreListId = upload.core?.id ?? listId!;

      // Before any genotype or result is written: see placeUpload. In a savepoint,
      // because a failed query would otherwise abort the whole upload.
      const position = await tx
        .transaction((savepoint) =>
          placeUpload(savepoint, clubId, {
            coreListId,
            codes: upload.coreCodes,
            hash: upload.genotypeHash,
          })
        )
        .catch((err) => {
          // The message only: the error object can carry the query's parameters.
          console.error(`placing dog ${dogId} on the map failed: ${(err as Error).message}`);
          return null;
        });

      written = true;
      await env.CERTIFICATES_BUCKET.put(key, upload.original, {
        customMetadata: { ext: isZip ? "zip" : "tped" },
      });

      const now = new Date();
      const genotype = {
        marker_list_id: listId!,
        genotypes: upload.genotypes,
        genotype_hash: upload.genotypeHash,
        core_list_id: coreListId,
        core_genotypes: pack(upload.coreCodes),
        fingerprint,
        original_key: key,
        original_hash: upload.originalHash,
        sample_number: upload.sampleNumber,
        uploaded_by: auth.memberId!,
        consented_by: auth.memberId!,
        consented_at: now,
        consent_version: CONSENT_VERSION,
        research_consent: upload.researchConsent,
        updated_at: now,
      };
      await tx
        .insert(dogGenotypes)
        .values({ dog_id: dogId, ...genotype })
        .onConflictDoUpdate({ target: dogGenotypes.dog_id, set: genotype });

      // A new file never keeps the old one's map position.
      const unplaced = { map_id: null, x: null, y: null, z: null };
      const result = { ...resultValues(figures), ...(position ?? unplaced) };
      await tx
        .insert(dogGeneticResults)
        .values({ dog_id: dogId, ...result })
        .onConflictDoUpdate({ target: dogGeneticResults.dog_id, set: result });

      await logDnaEvent(tx, {
        clubId,
        dogId,
        memberId: auth.memberId!,
        action: previous ? "dna_replace" : "dna_upload",
        changes: [{ field: "research_consent", old: null, new: upload.researchConsent }],
      });
      return { coreListId, sex: dog.sex };
    })
    .catch(async (err) => {
      if (written) {
        await env.CERTIFICATES_BUCKET.delete(key).catch((cleanup) =>
          console.error(`removing an unused DNA file failed for dog ${dogId}`, cleanup)
        );
      }
      throw err;
    });

  // The upload is committed: from here on, failures are logged, not reported.
  await removeOtherFiles(target).catch((err) =>
    console.error(`removing replaced DNA files failed for dog ${dogId}`, err)
  );
  // A list that just became the core leaves earlier dogs behind. Catch some up
  // now so the duplicate check can see them; the hourly job does the rest.
  if (upload.unusedList && !upload.core) {
    await rebuildCore(db, clubId, { limit: 10 }).catch((err) =>
      console.error("core rebuild failed", err)
    );
  }

  const warnings = [
    await findDuplicate(target, saved.coreListId, fingerprint).catch((err) => {
      console.error(`duplicate check failed for dog ${dogId}`, err);
      return null;
    }),
    sexWarning(figures, saved.sex),
  ];
  const found = warnings.filter((w): w is Warning => w !== null);
  // How admins hear of them. Codes only: the log never says which other dog.
  if (found.length) {
    await logDnaEvent(db, {
      clubId,
      dogId,
      memberId: auth.memberId!,
      action: "dna_warning",
      changes: found.map(({ code }) => ({ field: "dna_warning", old: null, new: code })),
    }).catch((err) => console.error(`recording DNA warnings failed for dog ${dogId}`, err));
  }
  return found;
}
