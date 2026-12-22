# Genetic Diversity Map Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let owners upload a dog's raw DNA file, see it on a fixed 3D map of the breed, compare dogs, and catch a listed sire or dam that the DNA shows is wrong.

**Architecture:** Pure genetics functions live in `shared/src/genetics/` and are used by the browser (reading files), the Worker (figures, comparisons) and Node scripts (building and loading maps). The Worker never parses text files or does heavy math. Original files go to the existing R2 bucket; packed genotypes go to PostgreSQL.

**Tech Stack:** TypeScript, Hono on Cloudflare Workers, Drizzle, PostgreSQL, React 19, TanStack Query, vitest. New: `fflate` (shared), `three` and `@types/three` (app), `ml-matrix` (api dev dependency).

**Spec:** `docs/superpowers/specs/2026-12-22-genetic-diversity-map-design.md`

## Global Constraints

- This repository is public. No club name, breed name, real dog name or real DNA in code, tests, fixtures or docs. Tests use synthetic data only.
- Anonymous map points carry only `x`, `y`, `z` and `kind`, in random order. All genetics responses send `Cache-Control: private, no-store`.
- Never use `isDogOwner()` or `memberOwnsDog()` for genetics access. Use Task 4's functions.
- For a dog the viewer may not see, dog and compare routes return the same 404 as for a dog that does not exist.
- Original file limit: 10 MB. Worker CPU budget: 10 ms per request.
- Figures, comparison and parent checks use chromosomes 1 to 38 only.
- Parent check limits: under 0.1% consistent, 0.1% to 0.3% unclear, over 0.3% mismatch.
- Figures, fingerprints, comparison, parent checks and the map use **core** genotypes, never a dog's full marker set. Two chip versions exist and their raw figures are not comparable.
- Map: 30 founders minimum unless preliminary; "Preliminary" below 50.
- Always filter by `club_id`, as existing routes do.
- Integration tests need `make up` and `make db-migrate`. They skip silently without a database, so confirm the output shows them running.

## Review Focus

1. **Wrong or damaged file** (the `.tfam`, a human DNA file, a zip with macOS extras, Windows line endings): a clear message, or a correct read. Never a stored partial result. Pinned in Task 1.
2. **Poor-quality sample** (many unreadable markers): refused with an explanation, because its figures would mislead. Pinned in Task 4.
3. **Dog changes owner:** the old owner loses access at once and the new owner gains it. Pinned in Task 4.
4. **File replaced after a mismatch:** the old result and its review disappear and a new check runs. Pinned in Task 5.
5. **Map with no dogs, one dog, or dogs waiting for placement:** the page still works. Pinned in Task 8.

## File Structure

```
shared/src/genetics/
  index.ts          exports everything below
  codes.ts          4-bit genotype codes, packing, comparison tables
  embark.ts         .tped text -> ParsedDna
  read-file.ts      zip or .tped bytes -> ParsedDna
  marker-list.ts    binary marker list and checksum
  figures.ts        inbreeding, variation, call rate
  compare.ts        two-dog comparison, parent and trio checks
  consent.ts        consent wording and version
  map-file.ts       MapFile type and zod schema
api/src/lib/genetics/
  access.ts         who may see or manage a dog's DNA
  store.ts          save, load and delete DNA
  parentage.ts      find and run needed parent checks
  placement.ts      dog position from a map index
api/src/routes/genetics.ts
api/src/scripts/genetics/
  pca.ts  founders.ts  build-map.ts  load-map.ts
api/src/test/auth.ts  bucket.ts  synthetic-dna.ts
app/src/features/genetics/
  dna-reader.worker.ts  useGenetics.ts  GeneticsTab.tsx  DnaUploadForm.tsx
  GeneticMapPage.tsx  MapScene.tsx  FlatMap.tsx  ParentageReviewPage.tsx
```

---

### Task 1: Read an Embark file

**Files:**
- Create: `shared/src/genetics/{index,codes,embark,read-file,marker-list}.ts`, `api/src/test/synthetic-dna.ts`
- Modify: `shared/package.json` (add `fflate@^0.8.4`; exports `./genetics` and `./genetics.js` -> `./src/genetics/index.ts`)
- Test: `api/src/lib/genetics/read-file.unit.test.ts`

Do not re-export genetics from `shared/src/index.ts`, so `fflate` stays out of the main app bundle.

**Interfaces, produces:**
- `encodePair(a: string, b: string): number`. Order does not matter. `0` missing, `AA 1, CC 2, GG 3, TT 4, AC 5, AG 6, AT 7, CG 8, CT 9, GT 10, II 11, DD 12, DI 13`. Anything else, or a `0` letter, is `0`.
- `pack(codes: Uint8Array): Uint8Array` (two per byte, first in the low half) and `unpack(packed: Uint8Array, count: number): Uint8Array`
- `interface MarkerList { chrom: Uint8Array; pos: Uint32Array; names: string[] }`
- `encodeChromPos(m: MarkerList): Uint8Array` (all chromosomes, then all positions little-endian) and `decodeChromPos(bytes: Uint8Array): { chrom: Uint8Array; pos: Uint32Array }`. Decode through `DataView` or a copied buffer, because database bytes may not be aligned.
- `reduceCodes(codes: Uint8Array, from: { chrom; pos }, to: { chrom; pos }): Uint8Array`: codes in `to`'s order, matched by chromosome and position with one linear merge, `0` where absent
- `markerListChecksum(m: MarkerList): Promise<string>`: SHA-256 hex over `encodeChromPos` followed by the names joined with `\n`
- `interface ParsedDna { lab: "embark"; sampleNumber: string | null; markers: MarkerList; codes: Uint8Array }`, sorted by chromosome, position, name
- `class DnaFileError extends Error { code: "NOT_TPED" | "NO_TPED_IN_ZIP" | "MULTIPLE_TPED" | "TOO_FEW_MARKERS" | "BAD_ROW" | "DUPLICATE_MARKER" }`
- `readDnaFile(bytes: Uint8Array, filename: string): ParsedDna`. `sampleNumber` is the `.tped` filename without its extension when that is 10 or more digits, otherwise `null`.
- `syntheticDog(opts: { seed: number; markers?: number; parents?: [SyntheticDog, SyntheticDog] }): SyntheticDog` and `toTped(dog: SyntheticDog): string`. Default 20,000 markers across chromosomes 1 to 42. Children inherit in long blocks, one crossover per 100 Mb on average.

- [ ] **Step 1: Write failing tests**

```ts
it("packs and unpacks odd-length data", () => {
  const codes = Uint8Array.from([0, 1, 6, 13, 10]);
  expect(unpack(pack(codes), 5)).toEqual(codes);
});
it("ignores letter order and treats unreadable letters as missing", () => {
  expect(encodePair("G", "A")).toBe(6);
  expect(encodePair("0", "A")).toBe(0);
  expect(encodePair("I", "D")).toBe(13);
});
it("reads a .tped", () => {
  const dog = syntheticDog({ seed: 1 });
  const dna = readDnaFile(utf8(toTped(dog)), "31000000000001.tped");
  expect(dna.sampleNumber).toBe("31000000000001");
  expect(dna.codes).toEqual(dog.codes);
});
it("has no sample number when the owner renamed the file", () => {
  expect(readDnaFile(utf8(tped), "rex.tped").sampleNumber).toBeNull();
});
it("reduces a large-chip dog to the small chip's markers", () => {
  // same dog written with 60,000 markers and with a 20,000-marker subset
  expect(reduceCodes(large.codes, large.markers, small.markers)).toEqual(small.codes);
});
it("reads Windows line endings identically", () => {
  expect(readDnaFile(utf8(tped.replaceAll("\n", "\r\n")), "1.tped").codes).toEqual(dog.codes);
});
it("reads a zip and ignores macOS extras", () => {
  const zip = zipSync({ "d/1.tped": utf8(tped), "d/1.tfam": utf8("x"), "__MACOSX/d/._1.tped": utf8("junk") });
  expect(readDnaFile(zip, "dog.zip").codes).toEqual(dog.codes);
});
it("gives the same checksum whatever order the rows are in", async () => { /* shuffle rows; compare markerListChecksum */ });
it.each([
  ["1.tfam", "S1 S1 0 0 2 -9\n", "NOT_TPED"],
  ["genome.txt", "# rsid\tchromosome\tposition\tgenotype\nrs1\t1\t100\tAA\n", "NOT_TPED"],
  ["1.tped", "1 m1 0 100 A A\n", "TOO_FEW_MARKERS"],
])("rejects %s", (name, text, code) => {
  expect(() => readDnaFile(utf8(text), name)).toThrow(expect.objectContaining({ code }));
});
```

Also assert `NO_TPED_IN_ZIP`, `MULTIPLE_TPED`, `BAD_ROW` (one row with five columns inside a valid file) and `DUPLICATE_MARKER`. Fewer than 10,000 markers is `TOO_FEW_MARKERS`.

- [ ] **Step 2: Run** `npm run --workspace=@breed-club/api test -- read-file`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement** to the interfaces above. When unzipping, use `fflate`'s filter to extract only the `.tped`, and refuse one that expands past 50 MB.
- [ ] **Step 4: Run the same command.** Expected: PASS. Then `npm run typecheck`. Expected: no errors.
- [ ] **Step 5: Commit** `feat(genetics): read Embark raw DNA files`

---

### Task 2: Figures, comparison and parent checks

**Files:**
- Create: `shared/src/genetics/{figures,compare}.ts`
- Test: `api/src/lib/genetics/figures.unit.test.ts`, `api/src/lib/genetics/compare.unit.test.ts`

**Interfaces:**
- Consumes: Task 1's codes and `syntheticDog`
- Produces:
  - `METHOD_VERSION = 1`
  - `interface Figures { callRate: number; heterozygosity: number; froh: number; xHeterozygosity: number | null; yCallRate: number | null }`
  - `computeFigures(codes, chrom, pos): Figures`
  - `interface Comparison { compared: number; sharedPct: number; oppositePct: number }`
  - `compareDogs(a: Uint8Array, b: Uint8Array, chrom: Uint8Array): Comparison`
  - `type ParentVerdict = "consistent" | "unclear" | "mismatch" | "insufficient"`
  - `parentVerdict(c: Comparison): ParentVerdict` (`insufficient` below 10,000 compared markers)
  - `trioMismatchPct(child, sire, dam, chrom): number`
  - `dnaSex(f: Figures): "male" | "female" | null`: male when `xHeterozygosity < 0.02` and `yCallRate >= 0.9`; female when `xHeterozygosity > 0.05` and `yCallRate < 0.5`; otherwise null

Definitions:
- **froh:** summed length of runs divided by summed first-to-last marker distance over chromosomes 1 to 38. A run is consecutive markers with no two-letter genotype, at least 25 markers and at least 1,000,000 bases. Missing markers neither break nor count toward a run.
- **sharedPct:** mean over markers both dogs have of letters in common (0, 1 or 2) divided by 2, times 100.
- **oppositePct:** percentage of those markers with no letter in common.

Build 16x16 lookup tables once at module load. Do not decode letters in the loop.

- [ ] **Step 1: Write failing tests**

```ts
it("measures known identical stretches", () => {
  // one chromosome, markers every 10 kb, 0-100 Mb, alternating AA/AG except 20-30 Mb all AA
  expect(computeFigures(codes, chrom, pos).froh).toBeCloseTo(0.1, 2);
});
it("ignores stretches under 1 Mb", () => { expect(shortRuns.froh).toBe(0); });
it("counts variation over readable autosomal markers only", () => { /* AA, AG, 0, plus AG on chrom 39 -> 0.5 */ });
it("scores a dog against itself as identical", () => {
  expect(compareDogs(d.codes, d.codes, chrom)).toMatchObject({ sharedPct: 100, oppositePct: 0 });
});
it.each([[0.09, "consistent"], [0.1, "unclear"], [0.3, "unclear"], [0.31, "mismatch"], [0.45, "mismatch"]])("%s%% is %s", (oppositePct, v) =>
  expect(parentVerdict({ compared: 79000, sharedPct: 80, oppositePct })).toBe(v));
it("accepts the true sire and rejects his full brother", () => {
  // grandparents -> sire and brother; sire x dam -> pup; 0.2% random genotype errors
  expect(parentVerdict(compareDogs(pup, sire, chrom))).toBe("consistent");
  expect(parentVerdict(compareDogs(pup, brother, chrom))).toBe("mismatch");
  expect(trioMismatchPct(pup, sire, dam, chrom)).toBeLessThan(0.5);
  expect(trioMismatchPct(pup, brother, dam, chrom)).toBeGreaterThan(1);
});
```

Run the last test over 20 seeds. Also assert `dnaSex` for `{ x: 0.002, y: 1 }` male, `{ x: 0.09, y: 0.18 }` female, and `{ x: 0.03, y: 0.7 }` null.

- [ ] **Step 2: Run** `npm run --workspace=@breed-club/api test -- figures compare`. Expected: FAIL.
- [ ] **Step 3: Implement both files.**
- [ ] **Step 4: Run again.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(genetics): diversity figures and parent checks`

---

### Task 3: Permission and tables

**Files:**
- Modify: `api/src/db/schema.ts`, `api/src/db/relations.ts`, `api/src/middleware/rbac.ts` (both flag blocks), `shared/src/roles.ts` (both interfaces and `PERMISSIONS`), `shared/src/types.ts` (member type), `shared/src/validation.ts` (`updateMemberSchema`), `app/src/pages/admin/MembersPage.tsx` (one `FlagToggle`, label "View Genetics"), `app/src/components/ProtectedRoute.tsx` (`flag` union), `api/src/routes/idor.int.test.ts` (add the flag to the fixture and to the not-leaked list)
- Create: migration `0032_*.sql`
- Test: `api/src/lib/genetics/schema.int.test.ts`

**Interfaces, produces:**
- `members.can_view_genetics boolean not null default false`
- `"genetics:view_all": { minLevel: 20, flag: "can_view_genetics" as const }`
- A `bytea` custom column type that returns a plain `Uint8Array`
- Tables:

| Table (export) | Columns besides `id` and `created_at` |
|---|---|
| `genetic_marker_lists` (`geneticMarkerLists`) | `lab`, `checksum` unique, `marker_count`, `chrom_pos` bytea, `names` text |
| `dog_genotypes` (`dogGenotypes`) | `dog_id` unique cascade, `marker_list_id`, `genotypes` bytea (every marker), `genotype_hash`, `core_list_id`, `core_genotypes` bytea, `fingerprint` bytea (from core), `original_key`, `original_hash`, `sample_number`, `uploaded_by`, `consented_by`, `consented_at`, `consent_version`, `research_consent` boolean, `updated_at` |
| `genetic_maps` (`geneticMaps`) | `club_id`, `checksum`, `label`, `version`, `is_preliminary`, `is_active`, `founder_count`, `contents` jsonb |
| `genetic_map_indexes` (`geneticMapIndexes`) | `map_id` cascade, `marker_list_id` cascade, `data` bytea; unique on the pair |
| `dog_genetic_results` (`dogGeneticResults`) | `dog_id` unique cascade, `call_rate`, `heterozygosity`, `froh`, `x_heterozygosity`, `y_call_rate` as real, `method_version`, `map_id` nullable set null, `x`, `y`, `z` nullable real |
| `parentage_checks` (`parentageChecks`) | `dog_id` cascade, `parent_id` cascade, `role` (`sire`/`dam`), `dog_hash`, `parent_hash`, `compared`, `opposite_pct`, `trio_pct` nullable, `verdict`, `outcome` nullable (`wrong_file`/`wrong_pedigree`/`unresolved`), `note`, `reviewed_by`, `reviewed_at`; unique on `(dog_id, parent_id, role)` |

- [ ] **Step 1: Write a failing test:** in `withRollback`, insert a dog, genotype `Uint8Array.from([0, 255, 16])`, result and check. Assert the bytes come back equal, and that deleting the dog removes all three rows.
- [ ] **Step 2: Run** `npm run --workspace=@breed-club/api test -- genetics/schema`. Expected: FAIL.
- [ ] **Step 3: Edit the schema**, then `npm run --workspace=@breed-club/api db:generate`. **Read the SQL.** Migrations 0030 and 0031 have no snapshots of their own, so remove any statement that is not the new column or the six tables.
- [ ] **Step 4: Wire the flag** through the files above, following `can_approve_ads`.
- [ ] **Step 5: Run** `make db-migrate`, then `npm run --workspace=@breed-club/api test` and `npm run typecheck`. Expected: all PASS.
- [ ] **Step 6: Commit** `feat(genetics): add genetics permission and tables`

---

### Task 4: Upload, view, download and delete

**Files:**
- Create: `api/src/lib/genetics/{access,store}.ts`, `api/src/routes/genetics.ts`, `shared/src/genetics/consent.ts`, `api/src/test/{auth,bucket}.ts`
- Modify: `api/src/index.ts` (mount `/api/genetics`), `api/src/routes/dogs.ts` (`GET /:id` and `DELETE /:id`), `api/src/routes/admin.ts` (`DELETE /dogs/:id`), `api/src/routes/idor.int.test.ts` (use the extracted token helper)
- Test: `api/src/routes/genetics.int.test.ts`

**Interfaces:**
- Consumes: Tasks 1 to 3
- Produces:
  - `ownsDogGenetics(auth, dog: { owner_id: string | null }): boolean`: `owner_id` is not null and equals `auth.contactId`
  - `canViewDogGenetics(auth, dog): boolean`: owner, or `hasPermission(auth, "genetics:view_all")`
  - `canManageDogGenetics(auth, dog): boolean`: owner, or `auth.isAdmin`
  - `deleteDogDna(env, db, dogId: string): Promise<void>`: in one transaction, deletes the rows (and the dog, when deleting a dog), then every R2 object under `genetics/<dogId>/`, following list pages. Objects go last so a failed deletion never destroys a file
  - `loadGenotype(db, dogId): Promise<{ codes: Uint8Array; coreListId: string; hash: string } | null>`, returning core codes
  - `getCoreList(db): Promise<{ id: string; chrom: Uint8Array; pos: Uint32Array } | null>`: the list with the fewest markers that some dog's DNA uses, so deleting a bad file restores the core
  - `rebuildCore(db, clubId, opts: { limit: number }): Promise<number>`: rebuilds core genotypes, fingerprint and figures for dogs whose `core_list_id` is out of date. Runs hourly with `limit: 10`, and without a limit in `load-map`.
  - `makeFingerprint(codes, chrom): Uint8Array`: packed codes of 512 evenly spaced autosomal markers
  - `createTestAuth(): { publicKey: string; token(userId: string): string }` and `createFakeBucket(): R2Bucket & { keys(): string[] }`
  - `CONSENT_VERSION = "2026-12"`, `CONSENT_TEXT`, `RESEARCH_CONSENT_TEXT`

Consent wording, exact:

```ts
export const CONSENT_TEXT =
  "I agree that the club may store this dog's DNA and use it to calculate diversity figures and to check listed parents. " +
  "Members will see this dog as an unnamed dot on the breed map. Admins, and people they authorize, can see its name and figures. " +
  "In a small collection, someone may be able to guess which dot is new. " +
  "Owners of dogs that list this dog as a parent will learn that its DNA is on file and whether it fits. " +
  "I can delete the DNA at any time. Its effect on the map lasts until the map is next rebuilt, and database backups keep a copy until they expire.";
export const RESEARCH_CONSENT_TEXT =
  "The club may also use this dog's DNA in its own research into health and traits. I can change this later.";
```

Routes, all needing level 10:

| Route | Request | Response |
|---|---|---|
| `GET /marker-lists/:checksum` | | `{ known: boolean }` |
| `POST /dogs/:id/dna` | multipart `original` file, `genotypes` blob, `markerListChecksum`, optional `chromPos` blob and `markerNames` text, `sampleNumber`, `consent` = `"true"`, `consentVersion`, `researchConsent` | `201 { warnings: Warning[] }` |
| `GET /dogs/:id` | | `{ hasDna, canManage, sampleNumber, lab, markerCount, uploadedAt, researchConsent, figures, percentiles, placement, parents }` |
| `PATCH /dogs/:id/consent` | `{ researchConsent: boolean }` | same as GET |
| `GET /dogs/:id/original` | | the file, `Content-Disposition: attachment` |
| `DELETE /dogs/:id` | | `204` |

`Warning = { code: "DUPLICATE" | "SEX_MISMATCH"; message: string; dogName?: string }`, with `dogName` only for `genetics:view_all` holders. `percentiles` and `placement` are `null` and `parents` is `[]` until Tasks 5 and 8. `placement` is `"placed" | "waiting" | "no_map"`.

Server checks, in order: manage access (404 otherwise), consent given and current (422), original at most 10 MB (400), marker list known or supplied with a matching recomputed checksum (400), 10,000 to 1,000,000 markers and `genotypes.length === Math.ceil(count / 2)` (400), call rate at least 0.9 (422, "Too many markers in this file could not be read. Ask your lab about the sample.").

**Duplicate:** at least 98% of readable fingerprint markers equal to another dog's. **Sex:** warn when `dnaSex` returns a value that differs from the dog's registered sex. Say nothing when either is unknown.

**Replacing:** write the new object, update the rows in a transaction, then delete the old object. If the transaction fails, delete the new object.

- [ ] **Step 1: Extract the token helper** from `idor.int.test.ts` into `test/auth.ts` and run that suite. Expected: PASS.
- [ ] **Step 2: Write failing tests** with an owner, a stranger, a clearance approver without the new flag, a flag holder and an admin:

| Case | Expected |
|---|---|
| Stranger or clearance approver: each dog route | 404, same body as an unknown dog ID |
| Flag holder: GET / original / POST / DELETE | 200 / 404 / 404 / 404 |
| Owner uploads, then GET | 201; `hasDna: true`, `figures.froh` within 0.001 of `computeFigures` |
| Upload with `consent` missing | 422, no rows and no R2 object |
| Upload with 15% of markers unreadable | 422, no rows and no R2 object |
| Genotypes one byte short, or wrong marker checksum | 400 |
| Same DNA uploaded to a second dog by another owner | 201 with `DUPLICATE` and no `dogName` |
| Same dog's DNA from the other chip version, uploaded to a second dog | 201 with `DUPLICATE` |
| Large-chip dog uploaded first, then a small-chip dog; `rebuildCore` runs | both on the small core list; the large dog's `froh` and `heterozygosity` recalculated; its full `genotypes` unchanged |
| Male DNA on a dog registered female | 201 with `SEX_MISMATCH` |
| Owner replaces the file | one row, one R2 object, new `original_hash` |
| `owner_id` changed to the stranger | old owner 404, new owner 200 |
| `DELETE /api/genetics/dogs/:id` | 204; no rows; `bucket.keys()` empty |
| `DELETE /api/dogs/:id` (pending dog) and `DELETE /api/admin/dogs/:id` | no genetics rows; `bucket.keys()` empty |
| Any 200 response | `Cache-Control` is `private, no-store` |

- [ ] **Step 3: Run** `npm run --workspace=@breed-club/api test -- genetics.int`. Expected: FAIL.
- [ ] **Step 4: Implement.** Add `canViewGenetics: boolean` to `GET /api/dogs/:id` so the app knows whether to show the tab. It depends only on access, never on whether DNA exists. Call `deleteDogDna` in both dog deletion routes after their permission checks and before the delete.
- [ ] **Step 5: Run the full API suite and typecheck.** Expected: PASS.
- [ ] **Step 6: Commit** `feat(genetics): upload, view and delete a dog's DNA`

---

### Task 5: Check listed parents

**Files:**
- Create: `api/src/lib/genetics/parentage.ts`
- Modify: `api/src/routes/genetics.ts`, `api/src/index.ts` (hourly job)
- Test: `api/src/routes/genetics-parentage.int.test.ts`

**Interfaces:**
- Consumes: `loadGenotype`, `compareDogs`, `parentVerdict`, `trioMismatchPct`
- Produces:
  - `runNeededParentChecks(db, clubId: string, opts: { dogId?: string; limit: number }): Promise<number>`
  - `interface ParentStatus { role: "sire" | "dam"; parentName: string; status: "consistent" | "unclear" | "mismatch" | "insufficient" | "no_dna" | "pending"; outcome: string | null }`
  - `getParentStatuses(db, dogId): Promise<ParentStatus[]>`
  - `GET /api/genetics/parentage` -> `{ checks: { id, dog: { id, name }, parent: { id, name }, role, verdict, oppositePct, trioPct, outcome, note }[] }`
  - `GET /api/genetics/parentage/:id/fits` -> `{ fits: { id, name }[] }`, one check at a time so a long list stays within the CPU budget
  - `PATCH /api/genetics/parentage/:id` with `{ outcome, note? }`

A stored check is **current** when `parent_id` still equals the dog's `sire_id` or `dam_id` for that role and both hashes match the stored genotypes. Every read joins on those conditions, so outdated rows are never shown. `runNeededParentChecks` finds listed pairs with DNA on both sides, the same `core_list_id` and no current check, then upserts, clearing `outcome`, `note`, `reviewed_by` and `reviewed_at`. With `dogId`, it covers that dog as child and as parent. Do not hook into code that writes `sire_id`; eight places do.

If both parents have DNA and the trio figure is over 0.3% while both single verdicts are `consistent`, store both as `unclear`.

Call it after an upload (`limit: 5`), at the start of `GET /dogs/:id` and `GET /parentage` (`limit: 5`), and hourly (`limit: 10`). Give each hourly job its own `catch`, so neither can stop the other.

`fits`: dogs whose fingerprint has at most 3 opposite markers against the child, then confirmed `consistent` with a full comparison. Leave out the listed parents and the child's own offspring.

- [ ] **Step 1: Write failing tests**

| Case | Expected |
|---|---|
| True sire listed | owner sees `consistent`; review list empty |
| Sire's full brother listed instead | owner and flag holder both see `mismatch`; `fits` includes the true sire for the flag holder only |
| Owner of the listed parent, not of the pup | 404 for the pup |
| Stranger calls either parentage route | 403 |
| Sire has no DNA | `no_dna` |
| Pup and true sire on different chip versions | `consistent` |
| One of the pair waiting for `rebuildCore` | `pending` |
| Dog not approved, viewer without `genetics:view_all` | every listed parent `pending`, whatever is on file; the review list still shows a mismatch |
| `sire_id` updated directly in the database to the true sire | next GET shows `consistent`; review list empty |
| Mismatch reviewed as `wrong_file`, then the file replaced correctly | outcome cleared; `consistent` |
| Review outcome recorded | owner sees `outcome` but never `note` or `fits` |

- [ ] **Step 2: Run** `npm run --workspace=@breed-club/api test -- genetics-parentage`. Expected: FAIL.
- [ ] **Step 3: Implement.** Both parentage routes use `requirePermission("genetics:view_all")`.
- [ ] **Step 4: Run again.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(genetics): check listed parents against DNA`

---

### Task 6: Map mathematics

**Files:**
- Create: `api/src/scripts/genetics/{pca,founders}.ts`; modify `api/package.json` (dev dependency `ml-matrix@^6.15.1`)
- Test: `api/src/scripts/genetics/pca.unit.test.ts`

Nothing outside `api/src/scripts/` may import these files, so `ml-matrix` never reaches the Worker.

**Interfaces, produces:**
- `selectMarkers(dogs: Uint8Array[], chrom, pos): number[]`: autosomal, two letters seen, missing in at most 5% of dogs, rarer letter at least 5%, and at least 50,000 bases apart
- `interface Axes { counted: number[]; other: number[]; means: Float32Array; weights: [Float32Array, Float32Array, Float32Array]; scores: number[][]; varianceShare: [number, number, number] }`. `counted` is the homozygous code (1 to 4) of the counted letter, `other` that of the second letter.
- `fitAxes(dogs: Uint8Array[], markers: number[]): Axes`
- `project(codes, markers, axes): [number, number, number]`
- `leaveOneOut(dogs, markers, axes): { founderScale: [number, number, number]; medianError: number }`, run on the fit's own axes, before any alignment
- `type Matrix3 = number[]`: nine numbers, row by row; a row vector times it gives the result
- `diagonal(scale: [number, number, number]): Matrix3`, the founder correction of a map that was not aligned
- `alignAxes(axes: Axes, founderScale: [number, number, number], target: number[][]): { axes: Axes; founderMatrix: Matrix3 }`: best rotation or reflection R of the founders' shown positions onto target positions of the same dogs; `founderMatrix` is R' diag(founderScale) R
- `suggestFounders(dogs: { id: string; codes: Uint8Array }[], chrom): string[]`: while any pair has `oppositePct` under 1, drop the dog with the most such pairs

Method: count letters (0, 1, 2), subtract each marker's mean, treat missing as the mean, and find eigenvectors of the dogs-by-dogs matrix. For `leaveOneOut`, refit without each founder, align to the full fit using the remaining founders, and project the one left out. `founderScale` per axis is the sum of full score times left-out projection over the sum of full score squared, clamped to 0..1. Founders are shown at score times `founderScale` (score times `founderMatrix` once aligned, because one number per axis is wrong after a turn that mixes a strong axis with a weak one), everyone else at the raw projection, so both are on the same footing and an axis without real structure goes flat. (Scaling newcomers up instead divides by almost nothing on such an axis.) `medianError` is the median distance between a founder's scaled score and its left-out projection, over the median distance of those projections from the center.

- [ ] **Step 1: Write failing tests** using 40 synthetic dogs in three groups with different letter frequencies:

```ts
it("separates the groups", () => { /* smallest distance between group centers > 3x largest distance from a dog to its own center */ });
it("projects a founder to its own score", () => { /* each axis within 1e-3 */ });
it("corrects the pull toward the center", () => {
  const { founderScale } = leaveOneOut(dogs, markers, axes);
  expect(founderScale[0]).toBeGreaterThan(0.5); expect(founderScale[0]).toBeLessThan(1);
  // 10 new dogs per group: new group centers lie closer to the scaled founders' centers than to the unscaled ones
});
it("lines a refit up with the previous map", () => {
  // flip one axis and swap two; after alignAxes, scores match the originals within 1e-3
  // also with a 45 degree turn of a real axis into a flat one: founders' shown positions are the turned originals within 1e-3
});
it("keeps one dog from each close pair", () => { /* parent and pup: exactly one remains */ });
```

- [ ] **Step 2: Run** `npm run --workspace=@breed-club/api test -- pca`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run again.** Expected: PASS in under 60 seconds.
- [ ] **Step 5: Commit** `feat(genetics): map axes with small-group correction`

---

### Task 7: Build and load a map

**Files:**
- Create: `shared/src/genetics/map-file.ts`, `api/src/lib/genetics/placement.ts`, `api/src/scripts/genetics/{build-map,load-map}.ts`
- Modify: `api/package.json` (`genetics:build-map`, `genetics:load-map`, in the style of `db:seed`), `api/src/lib/genetics/store.ts` (place new uploads), `README.md`
- Test: `api/src/scripts/genetics/map.int.test.ts`

**Interfaces:**
- Consumes: Task 6
- Produces:

```ts
interface MapFile {
  format: 1; label: string; version: string; createdAt: string;
  preliminary: boolean; founderCount: number;
  varianceShare: [number, number, number]; founderMatrix: number[]; // 9 numbers, row by row
  markers: { names: string[]; counted: string; other: string; means: number[]; weights: [number[], number[], number[]] };
  percentiles: { froh: number[]; heterozygosity: number[]; shared: number[] }; // 101 values each, 0th to 100th
  founderHashes: string[]; // dog_genotypes.genotype_hash
}
```

- `buildMapFile(input: { dogs: { id: string; codes: Uint8Array; hash: string }[]; markers: MarkerList; label: string; version: string; previous?: MapFile; allowSmall: boolean }): MapFile`
- `loadMapFile(db, clubId: string, file: MapFile): Promise<{ changed: boolean; placed: number }>`
- `encodeMapIndex(file: MapFile, list: MarkerList): Uint8Array` and `placeDog(codes: Uint8Array, index: Uint8Array, isFounder: boolean): [number, number, number]`. The index holds, per usable marker, its position in the marker list, counted code, mean and three weights, plus `founderMatrix`, which applies only when `isFounder` is true.
- `percentileOf(table: number[], value: number): number`

Commands:

```
genetics:build-map -- --suggest-founders > founders.yaml
genetics:build-map -- --founders founders.yaml --label "..." --version 2027-01 --out map.json [--previous old.json] [--preliminary] [--originals <folder>]
genetics:load-map  -- map.json
```

`founders.yaml` is a list of `- <dog id>  # name` lines, so no YAML library is needed. Print the leave-one-out `medianError` and warn above 0.25.

A map is built from core genotypes, so founders may come from either chip. Run `rebuildCore` first. `--originals` reads `<dog id>.tped` or `.zip` files with `readDnaFile`, lists dogs whose full packed codes differ from the database, and stops if there are any.

- [ ] **Step 1: Write failing tests**

| Case | Expected |
|---|---|
| Build with 29 founders, not preliminary | throws, names the 30 minimum |
| Same with `--preliminary`; build with 49; build with 50 | `preliminary` true; true; false |
| `JSON.stringify(mapFile)` | contains no dog ID and no dog name |
| Load, then load the same file again | `changed: true`, then `changed: false`; one active map |
| Load a second map | only the second is active; every dog has the new `map_id` |
| Founder placed | equals its axis score times `founderMatrix` within 1e-2 |
| Dog on a marker list lacking 30% of the map's markers | still placed |
| Dog on a list lacking more than half | `x` null, `map_id` null |
| Upload after a map is loaded, known list | placed immediately |
| Upload with a list the map has never seen | stored, not placed; placed after the next load |
| Malformed map file | rejected; previous map still active |
| `--originals` folder where one file differs from the database | stops and names that dog ID |

- [ ] **Step 2: Run** `npm run --workspace=@breed-club/api test -- genetics/map`. Expected: FAIL.
- [ ] **Step 3: Implement.** Loading runs in one transaction and recalculates figures whose `method_version` is out of date. If a list lacks some map markers, multiply positions by total weight squared over available weight squared, per axis.
- [ ] **Step 4: Run again.** Expected: PASS.
- [ ] **Step 5: Document** both commands in `README.md` under "Genetic map", including that raw DNA must never be committed.
- [ ] **Step 6: Commit** `feat(genetics): build and load breed maps`

---

### Task 8: Map and comparison routes

**Files:**
- Modify: `api/src/routes/genetics.ts`
- Test: `api/src/routes/genetics-map.int.test.ts`

**Interfaces, produces:**
- `GET /map?dog=<id>` (`requirePermission("research:access")`) -> `{ map: { label, version, preliminary, founderCount, varianceShare } | null, collected: number, target: 30, waiting: number, points: MapPoint[] }`
- `type MapPoint = { x: number; y: number; z: number; kind: "focus" | "mine" | "other"; id?: string; name?: string }`. `id` and `name` appear for the viewer's own dogs, and on every point for `genetics:view_all` holders.
- `GET /compare?a=&b=` (level 10) -> `{ sharedPct, percentile: number | null, comparable: boolean }`. `comparable` is false only while either dog waits for `rebuildCore`.
- `GET /dogs/:id` now fills `percentiles` and `placement`.

Only approved dogs count or appear. Shuffle with Fisher-Yates and `crypto.getRandomValues`.

- [ ] **Step 1: Write failing tests**

```ts
it("gives a member nothing that identifies other dogs", async () => {
  const body = await getMap(stranger);
  for (const p of body.points.filter((p) => p.kind === "other"))
    expect(Object.keys(p).sort()).toEqual(["kind", "x", "y", "z"]);
  expect(JSON.stringify(body)).not.toContain(ownerDogId);
});
it("does not highlight someone else's dog", async () => {
  const body = await getMap(stranger, ownerDogId);
  expect(body.points.some((p) => p.kind === "focus")).toBe(false);
});
```

| Case | Expected |
|---|---|
| Owner with `?dog=` their own dog and one more dog | one `focus`, one `mine`, both named |
| Flag holder with `?dog=` any dog | that dog `focus`; every point named |
| Clearance approver without the flag | others unnamed |
| No map loaded | 200, `map: null`, `points: []`, correct `collected` |
| Map loaded, one dog; map loaded, dogs waiting | 200 with 1 point; correct `waiting` |
| Pending dog with DNA | not counted, not shown |
| 20 requests with 10 dogs | not all in the same order |
| Compare own dog with someone else's | 404, same body as an unknown ID |
| Compare two own dogs; flag holder, any two | 200 |

- [ ] **Step 2: Run** `npm run --workspace=@breed-club/api test -- genetics-map`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the full API suite.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(genetics): map and comparison routes`

---

### Task 9: Genetics tab on the dog page

**Files:**
- Create: `app/src/features/genetics/{dna-reader.worker,useGenetics}.ts`, `{GeneticsTab,DnaUploadForm}.tsx`
- Modify: `app/src/pages/DogDetailPage.tsx` (tab shown when `data.canViewGenetics`), `app/src/hooks/useDogs.ts` (`DogResponse`), `app/src/lib/api.ts` (`postForm<T>(path, form, options)`, and `getBlob(path, options)` for the authorized download)

The app has no test runner, so this task is checked in the browser. Keep all logic that can be wrong in `shared/`, where it is tested.

**Interfaces, produces:** `useDogGenetics(dogId)`, `useUploadDna(dogId)`, `useDeleteDna(dogId)`, `useSetResearchConsent(dogId)`, `useGeneticMap(dogId?)`, `useCompareDogs(a?, b?)`, `useParentageReviews()`, `useReviewParentage()`. The worker takes `{ bytes: ArrayBuffer; filename: string }` and returns `{ ok: true; sampleNumber; markerCount; checksum; genotypes; chromPos; names }` or `{ ok: false; code }`.

- [ ] **Step 1: Build the upload form.** Choose a file, then show "Sample number **3100...** · 82,434 markers. Embark files do not name the dog. Check that this number matches **<dog name>** in your Embark account." with a required checkbox, "This is <dog name>'s file". Without a sample number, say "This file has been renamed, so we can't show its Embark sample number. Make sure it belongs to **<dog name>**." Then the two consent boxes. Upload stays disabled until the first two are ticked. Error text:

| Code | Message |
|---|---|
| `NOT_TPED`, `BAD_ROW`, `DUPLICATE_MARKER` | This doesn't look like an Embark raw data file. Download "Raw Data" from the dog's Embark page and choose the zip or the .tped file. |
| `NO_TPED_IN_ZIP` | This zip has no .tped file in it. |
| `MULTIPLE_TPED` | This zip has more than one dog's file. Upload one dog at a time. |
| `TOO_FEW_MARKERS` | This file looks incomplete. Download it again from Embark. |

- [ ] **Step 2: Build the tab** from the spec's sketch: figures, percentiles when present, parent status, research choice, Replace, Delete with confirmation, Download, and "See <name> on the map". Say "Position appears when the club next updates the map" for `waiting`. Mismatch text, exact: "This dog's DNA does not fit its listed <sire|dam>, <name>. A mixed-up file is a common cause. Check the sample number against your Embark account and replace the file if it is wrong. If the file is right, contact the club."
- [ ] **Step 3: Verify in the browser** with `breed-club-app` and `breed-club-api` from `.claude/launch.json` and a synthetic file from `toTped`. Upload, replace and delete it, then try a `.tfam`. Expected: figures appear, each error matches the table, no console errors, and the tab is absent when signed in as another member.
- [ ] **Step 4: Run** `npm run typecheck && npm run lint && npm run build:app`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(genetics): genetics tab and DNA upload`

---

### Task 10: The 3D map page

**Files:**
- Create: `app/src/features/genetics/{GeneticMapPage,MapScene,FlatMap}.tsx`
- Modify: `app/package.json` (`three@^0.188.0`, `@types/three`), `app/src/App.tsx` (`/genetic-map`, `minLevel={20}`, loaded with `React.lazy`), `app/src/components/Layout.tsx` ("Genetic Map" after "Health Statistics", members and up)

**Interfaces:** `MapScene` and `FlatMap` take `{ points: MapPoint[]; onHover(point: MapPoint | null): void }`.

- [ ] **Step 1: Build the scene.** Same scale on all three axes, so distances are honest. Colors and shapes: viewed dog, large diamond, `#b45309`; viewer's other dogs, medium sphere, `#1d4ed8`; others, small sphere, `#9ca3af`. Hovering an unnamed dot shows nothing. Use orbit controls with no automatic rotation. Render only when something changes. On unmount, dispose geometry, materials, renderer and controls.
- [ ] **Step 2: Build the page** from the spec's sketch: label, "Preliminary" badge, share of variation, legend with counts, Reset view, the note "Nearby dots are not always closely related. Use Compare to check.", and Compare limited to dogs with a name in `points`. Permission holders also get a searchable list that highlights a dot. With no map: "<n> dogs collected. A map needs about 30."
- [ ] **Step 3: Build the flat version:** SVG with a choice of two axes, same colors and shapes, used when WebGL is unavailable or the viewer picks "Flat view".
- [ ] **Step 4: Verify in the browser** with at least 40 synthetic dogs and a loaded preliminary map, as a member and as a flag holder. Check rotation, zoom, colors, `/genetic-map?dog=<someone else's dog>` showing no highlight, the flat view, a phone-width window, and the network response containing no names for the member.
- [ ] **Step 5: Run** `npm run typecheck && npm run lint && npm run build:app`. Expected: PASS, with `three` in its own chunk, not the main one.
- [ ] **Step 6: Commit** `feat(genetics): rotatable breed map`

---

### Task 11: Parent review page

**Files:**
- Create: `app/src/features/genetics/ParentageReviewPage.tsx`
- Modify: `app/src/App.tsx` (`/admin/parentage`, `minLevel={20} flag="can_view_genetics"`), `app/src/components/Layout.tsx` ("Parent Checks", admins and flag holders)

- [ ] **Step 1: Build the page:** mismatches first, then unclear, reviewed ones in a collapsed section. Each row shows the dog, listed parent, role, mismatch percentage, other dogs that fit, outcome choice and note. Heading text: "A mismatch means the DNA does not fit the listed parent. Rule out a mixed-up file before questioning the pedigree."
- [ ] **Step 2: Verify in the browser** with one synthetic mismatch: record an outcome, reload, then sign in as the owner and confirm they see the outcome but not the note or other matches.
- [ ] **Step 3: Run** `npm run typecheck && npm run lint && npm run build:app`. Expected: PASS.
- [ ] **Step 4: Commit** `feat(genetics): parent check review page`

---

### Task 12: Deployment and checks on real data

**Files:**
- Modify, in the private deployment repository: the three `deploy-*.yml` workflows, `README.md`

- [ ] **Step 1: Add the map loading step** to each workflow, as written in that repository's `docs/genetics-map.md`. It runs `load-map.ts` after seeding, only when a map file exists.
- [ ] **Step 2: Measure CPU.** Under `wrangler dev`, profile an upload with 230,000 markers, a map request with 200 dogs, and a review list with 5 checks. Expected: each under 10 ms. If one is over, stop and report it: the choice is the paid Workers plan or moving that work.
- [ ] **Step 3: Check real parents.** With files the club supplies, kept outside both repositories, run `compareDogs` on at least five pairs of certain parentage (three are already confirmed), two pairs of full siblings (one is already confirmed) and five other pairs. Expected: parents under 0.1%, everyone else over 0.3%. If not, revisit the limits before launch.
- [ ] **Step 4: Check sex and chip handling** on the same files. Expected: `dnaSex` matches every dog's registered sex, and at least one correct parent pair spans both chip versions.
- [ ] **Step 5: Check the axes against PLINK 2** on one dataset. Expected: correlation of at least 0.99 with each axis, ignoring sign.
- [ ] **Step 6: Commit** in the deployment repository: `feat: load genetic map on deploy`. Release and production deployment remain manual and belong to the owner.
