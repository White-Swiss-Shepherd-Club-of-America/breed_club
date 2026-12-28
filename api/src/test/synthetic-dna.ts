/**
 * Made-up dogs for tests.
 *
 * Every dog is a full genome on one fixed set of 240,000 markers, of which `markers` are
 * reported, so the same seed at a smaller count is an exact subset of the larger one.
 * The marker map depends only on the marker's index, never on a seed.
 *
 * Options:
 * - seed: the same options always give the same dog
 * - markers: how many to report, default 20,000 (at most 240,000), on chromosomes 1 to 42
 *   (39 is X, 40 is Y)
 * - sex: default derived from the seed. Males show one X letter twice and have a readable Y;
 *   females have two X chromosomes and an unreadable (0) Y
 * - parents: [sire, dam] (swapped if their sexes say so). The child inherits in long blocks,
 *   one crossover per 100 Mb on average, whatever marker count each dog reports
 * - group: a family within the breed, whose letter frequencies differ a little from the breed's.
 *   Ignored for a dog with parents, which has whatever they have
 */
import { encodePair, type MarkerList } from "@breed-club/shared/genetics";

export interface SyntheticDog {
  sex: "male" | "female";
  markers: MarkerList;
  codes: Uint8Array;
  /** Maternal and paternal alleles (0 or 1) at all 240,000 markers, reported or not. */
  haplotypes: [Uint8Array, Uint8Array];
}

const UNIVERSE = 240_000;
/** Coprime with UNIVERSE, near the golden ratio, so any prefix of the order is evenly spread. */
const STRIDE = 148_331;
const X = 39;
const Y = 40;
const MT = 42;
const CROSSOVER_SPACING = 100e6;
/** The furthest a group's letter frequency at one marker is from the breed's. */
const GROUP_SHIFT = 0.25;

/** 38 autosomes of 92 down to 24 Mb (2.2 Gb in all), then X, Y, the shared region and MT. */
const LENGTHS = [
  ...Array.from({ length: 38 }, (_, i) => Math.round(92e6 - (i * 68e6) / 37)),
  124e6,
  4e6,
  6.6e6,
  16_700,
];
const SEX_MARKER_COUNTS = [4800, 1200, 1700, 720];

function mix(n: number): number {
  let h = Math.imul(n ^ (n >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/** mulberry32 */
export function random(seed: number): () => number {
  let state = mix(seed);
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildUniverse() {
  const chrom = new Uint8Array(UNIVERSE);
  const pos = new Uint32Array(UNIVERSE);
  const frequency = new Float32Array(UNIVERSE);
  /** Genotype code by number of "1" alleles (0, 1, 2), three per marker. */
  const genotypes = new Uint8Array(UNIVERSE * 3);
  const names = new Array<string>(UNIVERSE);
  /** Index of each chromosome's first marker; chromosome c ends where c + 1 starts. */
  const start = [0, 0];

  const autosomal = LENGTHS.slice(0, 38).reduce((a, b) => a + b, 0);
  const autosomalMarkers = UNIVERSE - SEX_MARKER_COUNTS.reduce((a, b) => a + b, 0);
  let length = 0;
  for (let c = 1; c <= MT; c++) {
    length += LENGTHS[c - 1];
    const end =
      c <= 38
        ? Math.round((autosomalMarkers * length) / autosomal)
        : start[c] + SEX_MARKER_COUNTS[c - 39];
    const spacing = LENGTHS[c - 1] / (end - start[c]);
    for (let u = start[c]; u < end; u++) {
      chrom[u] = c;
      pos[u] = Math.floor((u - start[c] + 0.5) * spacing);
    }
    start.push(end);
  }

  const SNPS = ["AC", "AG", "AT", "CG", "CT", "GT"];
  for (let u = 0; u < UNIVERSE; u++) {
    const h = mix(u);
    const [a, b] = h % 100 === 0 ? "DI" : SNPS[h % SNPS.length];
    genotypes.set([encodePair(a, a), encodePair(a, b), encodePair(b, b)], u * 3);
    frequency[u] = 0.05 + 0.9 * (mix(h) / 4294967296);
    names[u] = `syn${String(u).padStart(6, "0")}`;
  }
  return { chrom, pos, frequency, genotypes, names, start };
}

/** Depends only on the group and the marker's index. */
function groupFrequency(frequency: number, group: number, u: number): number {
  const shift = (mix(mix(group + 0x1234567) ^ u) / 4294967296) * 2 - 1;
  return Math.min(1, Math.max(0, frequency + shift * GROUP_SHIFT));
}

let universe: ReturnType<typeof buildUniverse> | undefined;
const subsets = new Map<number, { indexes: Uint32Array; markers: MarkerList }>();

function subset(count: number) {
  let found = subsets.get(count);
  if (found) return found;
  if (count > UNIVERSE) throw new Error(`At most ${UNIVERSE} markers`);
  const { chrom, pos, names } = universe!;
  const chosen = new Uint8Array(UNIVERSE);
  for (let rank = 0; rank < count; rank++) chosen[(rank * STRIDE) % UNIVERSE] = 1;
  const indexes = new Uint32Array(count);
  for (let u = 0, i = 0; u < UNIVERSE; u++) if (chosen[u]) indexes[i++] = u;
  found = {
    indexes,
    markers: {
      chrom: Uint8Array.from(indexes, (u) => chrom[u]),
      pos: Uint32Array.from(indexes, (u) => pos[u]),
      names: Array.from(indexes, (u) => names[u]),
    },
  };
  subsets.set(count, found);
  return found;
}

/** One copy of each chromosome from a parent, switching between its two at crossovers. */
function gamete(parent: SyntheticDog, next: () => number): Uint8Array {
  const { pos, start } = universe!;
  const out = new Uint8Array(UNIVERSE);
  const gap = () => -Math.log(1 - next()) * CROSSOVER_SPACING;
  for (let c = 1; c <= MT; c++) {
    let strand = next() < 0.5 ? 0 : 1;
    let crossover = gap();
    for (let u = start[c]; u < start[c + 1]; u++) {
      for (; pos[u] >= crossover; crossover += gap()) strand ^= 1;
      out[u] = parent.haplotypes[strand][u];
    }
  }
  return out;
}

/** Copy chromosome c from one haplotype to another. */
function copy(c: number, from: Uint8Array, to: Uint8Array) {
  const { start } = universe!;
  to.set(from.subarray(start[c], start[c + 1]), start[c]);
}

export function syntheticDog(opts: {
  seed: number;
  markers?: number;
  sex?: "male" | "female";
  parents?: [SyntheticDog, SyntheticDog];
  group?: number;
}): SyntheticDog {
  universe ??= buildUniverse();
  const { chrom, frequency, genotypes } = universe;
  const sex = opts.sex ?? (mix(opts.seed ^ 0x5e5e5e5e) & 1 ? "male" : "female");
  const next = random(opts.seed);

  let maternal: Uint8Array;
  let paternal: Uint8Array;
  if (opts.parents) {
    let [sire, dam] = opts.parents;
    if (sire.sex === "female" && dam.sex === "male") [sire, dam] = [dam, sire];
    maternal = gamete(dam, next);
    paternal = gamete(sire, next);
    if (sex === "male") copy(X, maternal, paternal);
    copy(Y, sire.haplotypes[0], maternal);
    copy(Y, sire.haplotypes[0], paternal);
    copy(MT, dam.haplotypes[0], maternal);
    copy(MT, dam.haplotypes[0], paternal);
  } else {
    maternal = new Uint8Array(UNIVERSE);
    paternal = new Uint8Array(UNIVERSE);
    for (let u = 0; u < UNIVERSE; u++) {
      const share =
        opts.group === undefined ? frequency[u] : groupFrequency(frequency[u], opts.group, u);
      maternal[u] = next() < share ? 1 : 0;
      paternal[u] = next() < share ? 1 : 0;
    }
    if (sex === "male") copy(X, maternal, paternal);
    copy(Y, maternal, paternal);
    copy(MT, maternal, paternal);
  }

  const { indexes, markers } = subset(opts.markers ?? 20_000);
  const codes = new Uint8Array(indexes.length);
  for (let i = 0; i < indexes.length; i++) {
    const u = indexes[i];
    if (chrom[u] === Y && sex === "female") continue;
    codes[i] = genotypes[u * 3 + maternal[u] + paternal[u]];
  }
  return {
    sex,
    markers: {
      chrom: markers.chrom.slice(),
      pos: markers.pos.slice(),
      names: markers.names.slice(),
    },
    codes,
    haplotypes: [maternal, paternal],
  };
}

/** The three genotype codes a marker can show: both of one letter, one of each, both of the other. */
export function markerGenotypes(name: string): number[] {
  const u = Number(name.slice(3));
  return Array.from(universe!.genotypes.subarray(u * 3, u * 3 + 3));
}

const LETTERS = [
  "0 0", "A A", "C C", "G G", "T T", "A C", "A G", "A T", "C G", "C T", "G T", "I I", "D D", "D I",
];

export function toTped({ markers, codes }: Pick<SyntheticDog, "markers" | "codes">): string {
  const rows = markers.names.map(
    (name, i) => `${markers.chrom[i]} ${name} 0 ${markers.pos[i]} ${LETTERS[codes[i]]}\n`
  );
  return rows.join("");
}
