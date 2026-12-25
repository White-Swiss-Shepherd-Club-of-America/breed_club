/**
 * Builds a diversity map from a founding group.
 *
 * Usage, with DATABASE_URL and CLUB_SLUG set:
 *   build-map.ts --suggest-founders > founders.yaml
 *   build-map.ts --founders founders.yaml --label "..." --version 2027-01 --out map.json
 *     [--previous old.json] [--preliminary] [--originals <folder>]
 */
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { and, asc, eq, inArray } from "drizzle-orm";
import {
  compareDogs,
  computeFigures,
  decodeChromPos,
  mapFileSchema,
  pack,
  percentileTable,
  readDnaFile,
  unpack,
  type MapFile,
  type MarkerList,
} from "@breed-club/shared/genetics";
import type { Database } from "../../db/client.js";
import { dogGenotypes, dogs, geneticMarkerLists } from "../../db/schema.js";
import { encodeMapIndex, placeDog } from "../../lib/genetics/placement.js";
import { getCoreList, rebuildCore } from "../../lib/genetics/store.js";
import { asScript, type CommandContext } from "./command.js";
import { suggestFounders } from "./founders.js";
import { readMapFile } from "./load-map.js";
import { alignAxes, diagonal, fitAxes, leaveOneOut, selectMarkers } from "./pca.js";

const MIN_FOUNDERS = 30;
const PRELIMINARY_BELOW = 50;
/** Above this, left-out founders land far enough from home to distrust the map. */
const MAX_MEDIAN_ERROR = 0.25;
/** An axis that keeps less than this share of the founders' positions shows no real pattern. */
const FLAT_BELOW = 0.2;
/**
 * A founder shown at less than this share of its distance from the center is named. With up to four
 * lines, founders of well-represented ones keep 0.5 or more, and one alone in its line mostly 0.3 or
 * less. Three axes cannot separate more lines than that, and then most founders may be named.
 */
const SHRUNK_BELOW = 0.4;

interface BuildInput {
  /** The founders, with their genotypes on the core list. */
  dogs: { id: string; codes: Uint8Array; hash: string }[];
  /** The core list. */
  markers: MarkerList;
  label: string;
  version: string;
  previous?: MapFile;
  allowSmall: boolean;
}

/** The map file, with what the administrator should hear about it. */
export function buildMap({
  dogs: founders,
  markers,
  label,
  version,
  previous,
  allowSmall,
}: BuildInput) {
  if (founders.length < MIN_FOUNDERS && !allowSmall) {
    throw new Error(
      `A map needs at least ${MIN_FOUNDERS} founders, and there are ${founders.length}. ` +
        "Use --preliminary to build one anyway."
    );
  }
  const codes = founders.map((d) => d.codes);
  const used = selectMarkers(codes, markers.chrom, markers.pos);
  let axes = fitAxes(codes, used);
  // Before any alignment: one number per axis only holds on the fit's own axes.
  const { founderScale, medianError } = leaveOneOut(codes, used, axes);
  // Turning a map to match another changes no distance, so this holds for either.
  const shrunk = founders
    .filter((_, i) => {
      const score = axes.scores[i];
      const shown = Math.hypot(...score.map((v, k) => v * founderScale[k]));
      return shown < SHRUNK_BELOW * Math.hypot(...score);
    })
    .map((d) => d.id);
  let founderMatrix = diagonal(founderScale);

  let unaligned = false;
  if (previous) {
    const index = encodeMapIndex(previous, markers);
    if (index.length) {
      const isFounder = new Set(previous.founderHashes);
      const target = founders.map((d) => placeDog(d.codes, index, isFounder.has(d.hash)));
      ({ axes, founderMatrix } = alignAxes(axes, founderScale, target));
    } else {
      unaligned = true;
    }
  }

  const figures = codes.map((c) => computeFigures(c, markers.chrom, markers.pos));
  const shared = codes.flatMap((a, i) =>
    codes.slice(i + 1).map((b) => compareDogs(a, b, markers.chrom).sharedPct)
  );
  const file: MapFile = mapFileSchema.parse({
    format: 1,
    label,
    version,
    createdAt: new Date().toISOString(),
    preliminary: founders.length < PRELIMINARY_BELOW,
    founderCount: founders.length,
    varianceShare: axes.varianceShare,
    founderMatrix,
    markers: {
      names: used.map((i) => markers.names[i]),
      counted: axes.counted.join(""),
      other: axes.other.join(""),
      means: Array.from(axes.means),
      weights: axes.weights.map((w) => Array.from(w)),
    },
    percentiles: {
      froh: percentileTable(figures.map((f) => f.froh)),
      heterozygosity: percentileTable(figures.map((f) => f.heterozygosity)),
      shared: percentileTable(shared),
    },
    // Sorted, so that the order says nothing about the founders list.
    founderHashes: founders.map((d) => d.hash).sort(),
  });
  return { file, medianError, unaligned, founderScale, shrunk };
}

export function buildMapFile(input: BuildInput): MapFile {
  return buildMap(input).file;
}

const FOUNDER_LINE =
  /^-\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*(#.*)?$/i;

/** `- <dog id>  # name` lines, blank lines and comments. */
function parseFounders(text: string): string[] {
  return text.split("\n").flatMap((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return [];
    const id = FOUNDER_LINE.exec(line)?.[1];
    if (!id) throw new Error(`Line ${i + 1} of the founders file is not "- <dog id>  # name"`);
    return [id.toLowerCase()];
  });
}

async function coreMarkers(db: Database): Promise<MarkerList & { id: string }> {
  const core = await getCoreList(db);
  if (!core) throw new Error("No dog has DNA yet");
  const [list] = await db
    .select({ chromPos: geneticMarkerLists.chrom_pos, names: geneticMarkerLists.names })
    .from(geneticMarkerLists)
    .where(eq(geneticMarkerLists.id, core.id));
  return { id: core.id, ...decodeChromPos(list.chromPos), names: list.names.split("\n") };
}

const dnaColumns = {
  id: dogs.id,
  clubId: dogs.club_id,
  name: dogs.registered_name,
  status: dogs.status,
  packed: dogGenotypes.core_genotypes,
  genotypes: dogGenotypes.genotypes,
  hash: dogGenotypes.genotype_hash,
  coreListId: dogGenotypes.core_list_id,
};

/** The founders in the order listed, or an error naming every dog that cannot be one. */
async function loadFounders(db: Database, clubId: string, ids: string[], coreListId: string) {
  const rows = ids.length
    ? await db
        .select(dnaColumns)
        .from(dogs)
        .leftJoin(dogGenotypes, eq(dogGenotypes.dog_id, dogs.id))
        .where(inArray(dogs.id, ids))
    : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const problems: [string, string[]][] = [
    ["Listed twice", ids.filter((id, i) => ids.indexOf(id) !== i)],
    ["Unknown dog", ids.filter((id) => !byId.has(id))],
    ["In another club", rows.filter((r) => r.clubId !== clubId).map((r) => r.id)],
    [
      "Not approved",
      rows.filter((r) => r.clubId === clubId && r.status !== "approved").map((r) => r.id),
    ],
    ["No DNA", rows.filter((r) => r.clubId === clubId && !r.packed).map((r) => r.id)],
    [
      "Not yet on the core markers",
      rows
        .filter((r) => r.clubId === clubId && r.packed && r.coreListId !== coreListId)
        .map((r) => r.id),
    ],
  ];
  const messages = problems
    .filter(([, found]) => found.length)
    .map(([problem, found]) => `${problem}: ${found.join(", ")}`);
  if (messages.length) throw new Error(messages.join("\n"));
  return ids.map((id) => {
    const row = byId.get(id)!;
    return { ...row, packed: row.packed!, genotypes: row.genotypes!, hash: row.hash! };
  });
}

/**
 * Stops if an original file in `folder`, named `<dog id>.tped` or `.zip`, does not
 * give the genotypes the database holds: the browser read the file, not the server.
 */
async function checkOriginals(
  founders: Awaited<ReturnType<typeof loadFounders>>,
  folder: string,
  { log }: CommandContext
) {
  const files = await readdir(folder);
  const differ: string[] = [];
  let unchecked = 0;
  for (const founder of founders) {
    const found = files.filter((f) =>
      [`${founder.id}.tped`, `${founder.id}.zip`].includes(f.toLowerCase())
    );
    if (!found.length) unchecked++;
    for (const name of found) {
      const bytes = await readFile(join(folder, name));
      let codes: Uint8Array;
      try {
        codes = readDnaFile(bytes, name).codes;
      } catch (err) {
        throw new Error(`${name}: ${(err as Error).message}`);
      }
      if (!Buffer.from(pack(codes)).equals(Buffer.from(founder.genotypes))) differ.push(founder.id);
    }
  }
  if (differ.length) {
    throw new Error(`The original file differs from the database for: ${differ.join(", ")}`);
  }
  if (unchecked) log(`${unchecked} founders have no file in the folder and were not checked.`);
}

async function suggest({ db, clubId, out, log }: CommandContext) {
  const core = await coreMarkers(db);
  const rows = await db
    .select(dnaColumns)
    .from(dogs)
    .innerJoin(dogGenotypes, eq(dogGenotypes.dog_id, dogs.id))
    .where(
      and(
        eq(dogs.club_id, clubId),
        eq(dogs.status, "approved"),
        eq(dogGenotypes.core_list_id, core.id)
      )
    )
    .orderBy(asc(dogs.id));
  const ids = suggestFounders(
    rows.map((r) => ({ id: r.id, codes: unpack(r.packed, core.names.length) })),
    core.chrom
  );
  const names = new Map(rows.map((r) => [r.id, r.name.replace(/\s+/g, " ")]));
  log(`${ids.length} of ${rows.length} dogs suggested, leaving out close relatives.`);
  out(ids.map((id) => `- ${id}  # ${names.get(id)}`).join("\n"));
}

export async function run(args: string[], context: CommandContext): Promise<void> {
  const { db, clubId, cwd, log } = context;
  const { values: options } = parseArgs({
    args,
    options: {
      "suggest-founders": { type: "boolean" },
      founders: { type: "string" },
      label: { type: "string" },
      version: { type: "string" },
      out: { type: "string" },
      previous: { type: "string" },
      preliminary: { type: "boolean" },
      originals: { type: "string" },
    },
  });
  const { founders, label, version, out, previous, originals } = options;
  if (!options["suggest-founders"] && !(founders && label && version && out)) {
    throw new Error("Give --suggest-founders, or --founders, --label, --version and --out");
  }

  // Maps are built from core genotypes, so founders may come from either chip.
  const rebuilt = await rebuildCore(db, clubId, {});
  if (rebuilt) log(`Rebuilt the core genotypes of ${rebuilt} dogs.`);
  if (options["suggest-founders"]) return suggest(context);

  const ids = parseFounders(await readFile(resolve(cwd, founders!), "utf8"));
  const { id: coreListId, ...markers } = await coreMarkers(db);
  const rows = await loadFounders(db, clubId, ids, coreListId);
  if (originals) await checkOriginals(rows, resolve(cwd, originals), context);

  const { file, medianError, unaligned, founderScale, shrunk } = buildMap({
    dogs: rows.map((r) => ({
      id: r.id,
      codes: unpack(r.packed, markers.names.length),
      hash: r.hash,
    })),
    markers,
    label: label!,
    version: version!,
    previous: previous ? await readMapFile(resolve(cwd, previous)) : undefined,
    allowSmall: !!options.preliminary,
  });
  await writeFile(resolve(cwd, out!), JSON.stringify(file));

  if (unaligned) {
    log("Warning: too few markers match the previous map, so this one is not turned to match it.");
  }
  log(`Founder scale, axes 1 to 3: ${founderScale.map((v) => v.toFixed(2)).join(", ")}`);
  founderScale.forEach((scale, k) => {
    if (scale >= FLAT_BELOW) return;
    log(
      `Warning: axis ${k + 1} is flat. The founders show no steady pattern along it, ` +
        "so the map shows little or no difference between dogs there."
    );
  });
  for (const id of shrunk) {
    log(
      `Warning: founder ${id} is shown much nearer the center than its DNA puts it. ` +
        "The map cannot show this dog fairly. More dogs of its line may help."
    );
  }
  log(`Leave-one-out median error: ${medianError.toFixed(3)}`);
  if (medianError > MAX_MEDIAN_ERROR) {
    log(`Warning: above ${MAX_MEDIAN_ERROR}, so positions on this map are not very stable.`);
  }
  log(
    `Wrote ${out}: ${file.founderCount} founders, ${file.markers.names.length} markers` +
      (file.preliminary ? ", preliminary." : ".")
  );
}

asScript(import.meta.url, run);
