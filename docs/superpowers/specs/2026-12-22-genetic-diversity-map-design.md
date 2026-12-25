# Genetic diversity map: design

**Date:** 2026-12-22
**Status:** Approved 2026-12-22
**Size:** Project

Items marked **[call]** were decided by the author, not requested. Challenge any of them.

## Intent

Breeders need to see how genetically varied their breed is, and where one dog sits within
it, so they can make better-informed breeding choices. Owners upload the raw DNA file they
already have from a testing lab. The club gets a rotatable 3D map of the breed, a diversity
figure for each dog, and a way to compare two dogs.

This is the first of two projects. The second is a research tool for tracing inherited
problems (cardiac, elbows and others not yet known). This project stores enough that the
second one never has to ask owners for their files again.

## Goals

- Owners can upload, replace, download and delete a dog's raw DNA file.
- A 3D map of the club's breed that rotates, zooms and highlights the viewer's own dogs.
- Catch a listed sire or dam that the DNA shows is wrong, whenever both dogs have DNA on file.
- Diversity figures per dog, and a comparison between any two dogs the viewer may see.
- Dogs keep their positions when others are added. Positions change only when the club
  publishes a new map.
- Useful with one dog uploaded and no map.
- Works for any breed club. Nothing about a particular club or breed is in this repository.

## Non-goals

- Finding genes, or linking DNA to health or temperament records (project two).
- Predicting litters or recommending pairings.
- Importing individual health results from the DNA file.
- Correcting a pedigree automatically. The check raises a question; a person decides.
- Checking a parent that has no DNA on file.
- Changing the health rating.
- Labs other than Embark in the first version. See "File formats".

## Anti-goals

It has failed, even if it works, if:

- a regular member can work out which dot is someone else's dog from the app or its API;
- it presents closeness on the map as proof that two dogs are closely related;
- a withdrawn dog's DNA stays in the live database or file storage;
- it treats a parent mismatch as proof of wrongdoing, when a mixed-up file looks the same.

## Constraints

- One club per deployment.
- API runs on Cloudflare Workers: 10 ms CPU per request on the free plan, 128 MB memory.
- PostgreSQL only, no provider-specific features.
- This repository is public. Club data, maps and choices live with the deployment.

## Approaches

1. **Fixed map, built ahead of time (chosen).** A script builds the map from a founding group.
   The app places every other dog on it. Dogs stay put and no new server is needed. Someone
   must rebuild it occasionally.
2. **Recalculate from all dogs on every upload.** Simplest, but every upload moves every dog
   and one large litter can distort the map.
3. **Separate analysis service.** Strongest for research, but another system to run and
   secure before there is much data. The scripts in option 1 can move there later.

## Who sees what

| | Regular member | Owner, own dogs | Admin or `can_view_genetics` |
|---|---|---|---|
| Map | Yes | Yes | Yes |
| Another dog's name, ID or figures | **No** | n/a | Yes |
| Dog's figures | No | Yes | Yes |
| Compare | No | Between own dogs | Any two dogs |
| Parent check results | No | Yes, at the same time as admins | Yes |
| Download original file | No | Yes | Admin only **[call]** |
| Upload, replace, delete | No | Yes | Admin only **[call]** |

- New member flag `can_view_genetics`, granted by admins on the Members page like the
  existing flags. New permission `genetics:view_all: { minLevel: 20, flag: "can_view_genetics" }`.
- The map needs the existing `research:access` permission (member level). Owners below member
  level who can already register dogs (level 10) can upload and see their own dogs' figures, but
  not the map. **[call]**
- **Colors:** the dog being viewed is one color, the viewer's other dogs a second, all others
  a neutral third. The first two also differ in size or shape, so color is not the only cue.

Two rules protect this:

1. **A regular member can only highlight their own dogs.** If any dog's page highlighted its
   dot, a member could open each page in turn and name the whole map. For someone else's dog,
   the page shows no genetics section and does not reveal whether DNA is on file.
2. **Do not use `isDogOwner()` / `memberOwnsDog()` here.** They also return true for clearance
   approvers, and for unowned dogs when a club setting is on. Genetics access compares
   `auth.contactId` with `dog.owner_id`, and otherwise requires the permission.

Names are withheld by the server, not hidden in the page. Anonymous points carry only
coordinates, in random order, with no ID of any kind. Responses are `Cache-Control: private, no-store`.

**Known limit:** in a small collection, a member who sees a new dot soon after hearing that a
dog was uploaded can guess. Access control cannot fully prevent this. The consent text says so.

When a dog changes owner, access follows the current owner.

Existing routes let some people set a dog's owner to themselves. Once a dog has DNA, only its
current owner or an admin can do that, and a submitter who cannot manage its DNA cannot delete
the dog. Dogs without DNA are unaffected.

## Consent and removal

The upload form requires agreement that the DNA is stored, appears as an unnamed dot to
members, and is visible by name to admins and people they authorize. A separate optional box
allows use in club research. **[call]** Both are stored with who agreed, when, and the wording
version. The owner can change the research choice later.

Deleting removes the original file, stored genotypes, figures and position. It must also
happen when a dog is deleted. Both existing paths (`DELETE /api/dogs/:id` and
`DELETE /api/admin/dogs/:id`) currently leave stored files behind, so both need the file
removal added. Database rows cascade.

A published map contains breed-wide statistics only. A removed dog's influence on the axes
lasts until the next rebuild, which excludes it. Database backups keep deleted rows until they
expire on the provider's schedule. The consent text says both.

## Screens

Numbers and names below are made up.

**Dog page, Genetics tab** (owner and permission holders only)

```
Genetics                                   [Replace file] [Delete]
Embark · 82,434 markers · uploaded 3 Jan 2027

Inbreeding (from DNA)   0.31   higher than 64% of the map's founding dogs
Variation               0.26   higher than 41% of the map's founding dogs
May differ from your lab's figures, which are calculated differently.

[ See Nova on the map ]
```

**Genetic map page** (members)

```
Genetic map · <club's label>                       Axes 1 2 3 · 11% of variation
+---------------------------------------------+   ◆ Nova (viewing)
|         ·    ·                              |   ● Your other dogs (2)
|     ·      ◆     ·  ·                       |   · Other dogs (87)
|        ●        ·                           |
|   ·         ●        ·                      |   Compare
+---------------------------------------------+   [ Nova ] with [ Sif ]
Drag to rotate · scroll to zoom   [Reset view]    Matching DNA letters 84%

Nearby dots are not always closely related. Use Compare to check.
```

- Before a map exists: "12 dogs collected. A map needs about 30." Figures still appear, without
  percentiles.
- Permission holders see names on hover and in a searchable list.
- A new map is marked "Preliminary" when built from fewer than 50 dogs.
- Only approved dogs appear. No automatic rotation. If WebGL is unavailable, show a flat
  chart of two chosen axes.

## How it works

### Upload

1. The browser reads the file (zip, or the `.tped` on its own) in a web worker, so errors show immediately and the
   API stays within its CPU limit. Limit: 10 MB, the existing upload cap.
2. It produces a **marker list** (name, chromosome, position, in a canonical order) and a
   **genotype string** in that order.
3. It sends the original, the genotype string, and the marker list if the server lacks it.
4. The server checks access, consent, sizes and checksums, then stores everything and
   calculates figures and position.

Warnings go to admins and the uploader, without naming another dog to the uploader:
the file nearly matches one already stored for a different dog, or the DNA's sex differs from
the registry's. They do not block the upload. Admins find them in the dog's edit history, which
records only the kind of warning. **[call]**

The browser's reading is not trusted permanently: the build script has an optional
`--originals <folder>` step that re-reads original files the administrator has downloaded and
reports any genotype string that does not match. **[call]**

### Storage

- **Originals:** existing `CERTIFICATES_BUCKET`, under `genetics/<dog id>/<uuid>`. The existing
  certificate and photo routes only serve their own prefixes, so they cannot expose these.
  Reusing the bucket means no new setup for clubs. **[call]**
- **Genotypes:** PostgreSQL `bytea`, 4 bits per marker, 40 to 115 KB per dog depending on the chip. The code records
  the actual pair of letters (AA, AG, ... II, ID, DD, missing), because one dog's file cannot
  tell us both possible letters at each marker. **All markers are kept**, not just those the
  map uses. This is the main foundation for project two.
- **Core copy:** each dog's genotypes at the **core markers** only, the smallest marker list on
  file. Figures, comparison, parent checks and the map all use it. Without it, dogs tested on
  different chips cannot be compared fairly: the same two dogs measured 0.20 variation on the
  large chip's markers and 0.24 to 0.25 on the core. If a smaller list ever arrives, core copies are rebuilt.

| Table | Holds |
|---|---|
| `genetic_marker_lists` | lab, checksum, count, compressed list |
| `dog_genotypes` | dog (unique, cascade), marker list, genotype data, original's key and checksum, uploader, consent fields |
| `dog_genetic_results` | dog (unique, cascade), inbreeding, variation, call rate, method version, map ID, x, y, z |
| `parentage_checks` | dog, parent, sire or dam, markers compared, mismatches, result, review outcome, note, reviewer |
| `genetic_maps` | label, version, checksum, contents, founder count, preliminary, active |

Method versions let figures be recalculated when a method changes.

### Figures **[call]**

- **Inbreeding:** share of the genome in long identical stretches (runs of homozygosity of at
  least 1 Mb). Needs no reference group.
- **Variation:** share of readable markers where the dog has two different letters.
- **Comparison:** average share of matching letters across markers both dogs have, with its
  percentile among founder pairs. Raw percentages look high within any breed, so the
  percentile carries the meaning.

Percentiles come from the active map. The calculations are pure functions in `shared/`, used by
both the API and the scripts.

### Checking listed parents

A dog gets one of each parent's two letters at every marker. If a listed parent has AA and the
dog has GG, that parent cannot have supplied either letter. Real parents show almost none of
these mismatches; wrong ones show many.

| Mismatches, as a share of markers both dogs have | Result |
|---|---|
| Under 0.1% | Consistent with being the parent |
| 0.1% to 0.3% | Unclear, needs a person to look |
| Over 0.3% | **Not the parent, or the wrong file** |

Measured on ten real files, two of them on a different chip, plus simulated litters:

- Three pairs looked like parent and child, at 0.000%, 0.004% and 0.008%. Two of them cross chips.
- One dog fits a sire and dam together at 0.008%. Wrong pairings of the same dogs showed 3% to 14%.
- One pair of full siblings showed 0.45%. A sibling must not pass as a parent, which is
  why the upper limit is 0.3%.
- The other 41 pairs showed 2.4% to 5.9%.
- Simulated true sires showed at most 0.02%. A full brother of the true sire showed at least
  1.7%, and other wrong dogs at least 1.5%.

The club confirmed these relationships from its pedigrees: three parent-and-pup pairs, including
one complete sire, dam and pup, and one pair of full siblings. Check at least two more certain
parent-and-pup pairs and another pair of full siblings before launch.

**When it runs:** when DNA is uploaded or replaced, when a dog's Genetics tab or the review list
is opened, and hourly. Each run looks for listed pairs that have no up-to-date check, so a sire
changed anywhere in the app is picked up without extra code in each place that can change it. It
covers the dog's listed parents and its listed offspring. If both parents have DNA on file, it
also checks them together, which separates right from wrong more widely.

For someone who may not see all dogs, opening a tab or uploading checks the parents of approved
dogs only. Otherwise, listing any dog as a parent of a new one and timing the page would tell
whether that dog has DNA on file.

**What happens on a mismatch:**

1. The dog's owner sees it on the dog's Genetics tab, and it appears in a review list for admins
   and `can_view_genetics` holders, at the same time. The owner's message says the DNA does not
   fit the listed parent, that a mixed-up file is a common cause, and how to replace the file.
2. The review list, but not the owner's page, shows whether any other stored dog fits as a parent.
   That helps tell a mixed-up file from a wrong pedigree. **[call]**
3. The reviewer records an outcome: wrong file, wrong pedigree, or unresolved, with a note.
4. The owner sees the outcome too. Regular members never see any of this, and neither does the
   listed parent's owner unless they also own the dog. **[call]**

An owner sees results only once the club has approved the dog. Until then its submitter can change the
listed parents freely, and could try one dog after another to learn which have DNA on file and which
are related. Admins and `can_view_genetics` holders see a mismatch straight away. **[call]**

It never edits the pedigree and does not block registration. **[call]** Anyone who changes the
sire or dam does so through the existing audited edit.

**Limits:** it needs DNA from both dogs. Without the sire's file the page says "Sire: not
checked, no DNA on file." Two matching dogs could be parent and child in either direction, so
the check relies on birth dates. A dog's owner does learn whether its listed parents have DNA on
file; this is the one exception to hiding that. The consent text says DNA may be used to check listed parents.

### Building a map

`npm run --workspace=api genetics:build-map`, run by a club administrator. It reads
genotypes from the database, so it needs that environment's `DATABASE_URL`.

1. Suggest a founding group with few close relatives. The administrator reviews the list.
2. Drop markers that are mostly missing or barely vary, and thin those close together.
3. Find the three directions that separate the founders most (principal component analysis).
4. Measure how much of each founder's position survives when that founder is left out, and store
   a correction. Founders help define the axes, so they land farther out than later dogs
   would. Bringing founders in by this amount puts everyone on the same footing. An axis with no
   real pattern goes flat instead of showing noise as distance. This is measured before step 5,
   and turns with the map.
5. Turn the new map to line up with the previous one, so a rebuild moves dogs as little as possible.
6. Write one file: markers with averages and weights, corrections, percentiles, share of
   variation, label, founder count. It holds no dog IDs or genotypes, only a one-way checksum of each founder's data so the
   app knows which dogs the correction in step 4 applies to.

**Known limit:** relatives of founders inherit some of what made the founders land too far out, but
they do not get the founders' correction. With synthetic dogs, unrelated newcomers landed as far from
the center as founders are shown (0.20 against 0.19), pups of one founder at 0.24 and pups of two at
0.27, about 40% too far. The direction is right; the distance is not. The page must say that
distances are approximate and point to Compare, which uses every core marker. A correction by
relatedness to each founder can be added without changing the map file or the database. Decide when
the first real founding group exists, by measuring it on real relatives.

It refuses fewer than 30 founders unless told the map is preliminary. **[call]** 30 and 50 are
working rules, not scientific thresholds; the left-out results show whether a map is stable.

Markers are matched by name, not position. The positions look consistent with the CanFam3.1
version of the dog genome, but the files do not say.

### Loading a map

`npm run --workspace=api genetics:load-map -- <file>` loads and activates a map, then repositions
every dog. Running it twice with the same file changes nothing. Deployments keep the file in
their own private configuration and run this after seeding.

### API

| Route | Purpose |
|---|---|
| `POST /api/genetics/dogs/:id/dna` | Upload or replace |
| `GET /api/genetics/dogs/:id` | Status and figures |
| `PATCH /api/genetics/dogs/:id/consent` | Change research choice |
| `GET /api/genetics/dogs/:id/original` | Download |
| `DELETE /api/genetics/dogs/:id` | Remove everything |
| `GET /api/genetics/map?dog=` | Points for this viewer |
| `GET /api/genetics/compare?a=&b=` | Compare two visible dogs |
| `GET /api/genetics/parentage` | Review list |
| `PATCH /api/genetics/parentage/:id` | Record a review outcome |

On the dog and compare routes, a dog the viewer may not see returns the same 404 whether or not
it has DNA on file. On the map route, `?dog=` for such a dog is ignored and the normal map returned.

### Chart

Three.js with orbit controls, loaded only on the map page. **[call]**

## File formats

First version: Embark raw data, both chip versions. Checked against ten real downloads:

- A `.tped` text file (2.7 MB, about 0.8 MB compressed) and a one-line `.tfam`.
- Each `.tped` row is chromosome, marker name, a zero, position, and two letters. Letters are
  A, C, G, T, I, D, or 0 for unreadable. About 0.3% of markers were unreadable.
- **Two chip versions.** Eight files hold 82,434 markers and two hold 229,921 (7.1 MB). Every
  marker on the small one is on the large one, with the same name, position and letters.
- Chromosomes 1 to 38 hold 79,505 of the smaller chip's markers. 39 to 42 are X, Y, the shared X/Y region and
  mitochondrial DNA. Figures, comparison and parent checks use 1 to 38 only.
- **The file never names the dog.** It has only the lab's sample number. An owner can easily
  attach the wrong file, so the form shows the number and asks them to confirm. Store it.
  Owners rename files, so the number may be missing.

Readers sit behind one interface so other labs can be added.

Wisdom Panel is deferred: its files reportedly hold about 15,000 markers, and it is unclear
whether owners can get them.

Sex is clear from the file. Four males read at least 99% of Y markers and had two different
letters at under 0.2% of X markers. Six females read about 18% of Y markers and had two
different letters at 9% or more of X markers.

## Testing

- Access: regular member, owner, clearance approver without the flag, flag holder and admin,
  against every route. Assert that anonymous points contain only coordinates.
- `?dog=` for someone else's dog neither highlights nor errors differently.
- Deleting DNA, and deleting a dog by either path, leaves no file or row.
- Figures match synthetic dogs whose identical stretches and letters are known in advance.
- Axes match PLINK 2 on one dataset, checked by hand before launch.
- Parent checks: true parent, true parent's full sibling, unrelated dog, missing DNA, a changed
  sire, and a replaced file. The dog's owner sees a mismatch at once;
  the listed parent's owner and regular members do not.
- A left-out founder lands near its original position.
- Loading a map twice is harmless.
- No real dog's DNA is ever committed as a test file.

## Risks

- **Wrong file attached.** Files do not name the dog. The duplicate, sex and parent checks
  catch many of these, not all.
- **CPU limit.** Placing a dog took 0.2 ms on a laptop, so 10 ms looks comfortable. Confirm in a
  Worker, including the upload step.
- **Too few files.** The tool stays useful for individual dogs until there are enough.

## Left to the builder

Exact filter thresholds, component structure, camera behavior, wording within the rules above,
and the numerical library used by the build script.
