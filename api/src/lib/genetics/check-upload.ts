/**
 * Checks an upload before anything is stored. Nothing the client computed is
 * trusted, and nothing here makes an object per marker: a request has little
 * CPU time and a file can hold 300,000 markers.
 */
import { and, eq, ne } from "drizzle-orm";
import {
  CONSENT_VERSION,
  decodeChromPos,
  MAX_MARKERS,
  pack,
  reduceCodes,
  unpack,
} from "@breed-club/shared/genetics";
import type { Database } from "../../db/client.js";
import { dogGenotypes, geneticMarkerLists } from "../../db/schema.js";
import { ApiError, badRequest } from "../errors.js";
import { getCoreList, loadLocations, type CoreList } from "./store.js";

const MAX_ORIGINAL_BYTES = 10 * 1024 * 1024;
const MIN_MARKERS = 10_000;
const MAX_NAME_LENGTH = 100;
const MAX_SAMPLE_LENGTH = 100;
const AUTOSOMES = 38;
const MAX_CHROMOSOME = 42;
const MIN_CALL_RATE = 0.9;
/** Share of the smaller list's markers that must also be on the other list. */
const MIN_OVERLAP = 0.9;
/** A list's smallest size next to the core's. The two chips in use are at 0.36. */
const MIN_SIZE_SHARE = 0.25;

export interface CheckedUpload {
  original: Uint8Array;
  originalHash: string;
  sampleNumber: string | null;
  researchConsent: boolean;
  /** Set when the server already has this marker list. */
  listId: string | null;
  /** Set when it does not. */
  newList: { checksum: string; count: number; chromPos: Uint8Array; names: string } | null;
  genotypes: Uint8Array;
  genotypeHash: string;
  /** No other dog's DNA is on this list. */
  unusedList: boolean;
  /** Null when this upload's own list is, or becomes, the core. */
  core: CoreList | null;
  coreCodes: Uint8Array;
  coreLocations: { chrom: Uint8Array; pos: Uint32Array };
}

export async function sha256(bytes: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

const unprocessable = (code: string, message: string) => new ApiError(422, code, message);

async function filePart(form: FormData, name: string, maxBytes: number): Promise<Uint8Array> {
  const value = form.get(name) as unknown;
  if (!(value instanceof Blob) || value.size === 0) throw badRequest(`Missing file: ${name}`);
  if (value.size > maxBytes) throw badRequest(`File too large: ${name}`);
  return new Uint8Array(await value.arrayBuffer());
}

function textPart(form: FormData, name: string): string {
  const value = form.get(name) as unknown;
  if (typeof value !== "string") throw badRequest(`Missing field: ${name}`);
  return value;
}

const CR = 13;
const LF = 10;

/**
 * Marker names as UTF-8, one line each. Multipart form encoding turns each
 * newline in a text field into CR LF, so the CRs are squeezed out here, in one
 * pass over the bytes: replaceAll() on 230,000 lines costs several times more.
 */
function readNames(text: string) {
  const bytes = new TextEncoder().encode(text);
  let length = 0;
  let count = 0;
  let characters = 0;
  for (let i = 0; i <= bytes.length; i++) {
    const b = i < bytes.length ? bytes[i] : LF;
    if (b === CR) {
      if (bytes[i + 1] !== LF) throw badRequest("Marker names must not contain line breaks");
      continue;
    }
    if (b === LF) {
      if (characters === 0 || characters > MAX_NAME_LENGTH) {
        throw badRequest("Marker names must be 1 to 100 characters");
      }
      characters = 0;
      count++;
      if (i === bytes.length) break;
    } else if ((b & 0xc0) !== 0x80) {
      characters++; // not a UTF-8 continuation byte
    }
    bytes[length++] = b;
  }
  return { bytes: bytes.subarray(0, length), count };
}

/** Canonical order, which reduceCodes depends on, and a whole genome. */
function checkLocations({ chrom, pos }: { chrom: Uint8Array; pos: Uint32Array }) {
  const seen = new Uint8Array(MAX_CHROMOSOME + 1);
  for (let i = 0; i < chrom.length; i++) {
    const c = chrom[i];
    if (c < 1 || c > MAX_CHROMOSOME) throw badRequest("Invalid chromosome");
    if (i > 0 && (c < chrom[i - 1] || (c === chrom[i - 1] && pos[i] <= pos[i - 1]))) {
      throw badRequest("Markers must be in order, one to a position");
    }
    seen[c] = 1;
  }
  for (let c = 1; c <= AUTOSOMES; c++) {
    if (!seen[c]) throw badRequest(`The file has no markers on chromosome ${c}`);
  }
}

/** How many markers two ordered lists share, by chromosome and position. */
function countShared(
  a: { chrom: Uint8Array; pos: Uint32Array },
  b: { chrom: Uint8Array; pos: Uint32Array }
): number {
  let shared = 0;
  for (let i = 0, j = 0; i < a.chrom.length && j < b.chrom.length; ) {
    const order = a.chrom[i] - b.chrom[j] || a.pos[i] - b.pos[j];
    if (order === 0) shared++;
    if (order <= 0) i++;
    if (order >= 0) j++;
  }
  return shared;
}

/** The same autosomal call rate as the stored figures. */
function checkCallRate(codes: Uint8Array, chrom: Uint8Array) {
  let total = 0;
  let readable = 0;
  for (let i = 0; i < codes.length; i++) {
    if (chrom[i] > AUTOSOMES) continue;
    total++;
    if (codes[i] !== 0) readable++;
  }
  if (!total || readable / total < MIN_CALL_RATE) {
    throw unprocessable(
      "LOW_CALL_RATE",
      "Too many markers in this file could not be read. Ask your lab about the sample."
    );
  }
}

async function readNewList(form: FormData, checksum: string) {
  const chromPos = await filePart(form, "chromPos", MAX_MARKERS * 5);
  const names = readNames(textPart(form, "markerNames"));
  const data = new Uint8Array(chromPos.length + names.bytes.length);
  data.set(chromPos);
  data.set(names.bytes, chromPos.length);
  if ((await sha256(data)) !== checksum) throw badRequest("The marker list checksum does not match");
  if (chromPos.length % 5 !== 0) throw badRequest("The marker positions are incomplete");
  const count = chromPos.length / 5;
  if (names.count !== count) {
    throw badRequest("The number of marker names does not match the markers");
  }
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(names.bytes);
  return { checksum, count, chromPos, names: text };
}

export async function checkUpload(
  db: Database,
  form: FormData,
  dogId: string
): Promise<CheckedUpload> {
  if (form.get("consent") !== "true" || form.get("consentVersion") !== CONSENT_VERSION) {
    throw unprocessable("CONSENT_REQUIRED", "You must agree to the current consent wording");
  }
  const original = await filePart(form, "original", MAX_ORIGINAL_BYTES);

  const checksum = textPart(form, "markerListChecksum");
  if (!/^[0-9a-f]{64}$/.test(checksum)) throw badRequest("Invalid marker list checksum");
  const [known] = await db
    .select({ id: geneticMarkerLists.id, count: geneticMarkerLists.marker_count })
    .from(geneticMarkerLists)
    .where(eq(geneticMarkerLists.checksum, checksum));
  const newList = known ? null : await readNewList(form, checksum);
  const count = known ? known.count : newList!.count;

  if (count < MIN_MARKERS || count > MAX_MARKERS) {
    throw badRequest("A file must have 10,000 to 300,000 markers");
  }
  const genotypes = await filePart(form, "genotypes", Math.ceil(MAX_MARKERS / 2));
  if (genotypes.length !== Math.ceil(count / 2)) {
    throw badRequest("The genotypes do not match the number of markers");
  }
  const codes = unpack(genotypes, count);
  for (let i = 0; i < count; i++) if (codes[i] > 13) throw badRequest("Invalid genotype code");
  // The unused half of the last byte must not change the hash.
  if (count % 2) genotypes[genotypes.length - 1] &= 0x0f;

  let locations: { chrom: Uint8Array; pos: Uint32Array };
  if (newList) {
    locations = decodeChromPos(newList.chromPos);
    checkLocations(locations);
  } else {
    locations = await loadLocations(db, known.id);
  }
  checkCallRate(codes, locations.chrom);

  const current = await getCoreList(db, dogId);
  // A list no other dog's DNA is on gets the same checks as a new one.
  const [user] = known
    ? await db
        .select({ id: dogGenotypes.id })
        .from(dogGenotypes)
        .where(and(eq(dogGenotypes.marker_list_id, known.id), ne(dogGenotypes.dog_id, dogId)))
        .limit(1)
    : [];
  const unused = !user;
  let core: CoreList | null = null;
  if (current) {
    const size = current.chrom.length;
    const tooSmall = count < MIN_SIZE_SHARE * size;
    if (
      unused &&
      (tooSmall || countShared(locations, current) < MIN_OVERLAP * Math.min(count, size))
    ) {
      throw unprocessable(
        "MARKER_MISMATCH",
        "This file's markers don't match the DNA files this club already has. Contact the club."
      );
    }
    const staysCore = unused ? count >= size : known.id !== current.id;
    if (staysCore) core = current;
  }

  let coreCodes = codes;
  if (core) {
    coreCodes = reduceCodes(codes, locations, core);
    checkCallRate(coreCodes, core.chrom);
  }

  const sample = String(form.get("sampleNumber") ?? "").trim();
  if (sample.length > MAX_SAMPLE_LENGTH || /\p{Cc}/u.test(sample)) {
    throw badRequest("Invalid sample number");
  }

  return {
    original,
    originalHash: await sha256(original),
    sampleNumber: sample || null,
    researchConsent: form.get("researchConsent") === "true",
    listId: known?.id ?? null,
    newList,
    genotypes,
    genotypeHash: await sha256(pack(codes)),
    core,
    unusedList: unused,
    coreCodes,
    coreLocations: core ?? locations,
  };
}
