/** Diversity figures for one dog, from its genotype codes on markers in canonical order. */
import { PAIRS } from "./codes.js";

/** Bump when a change here or in compare.ts would give stored results different values. */
export const METHOD_VERSION = 1;

export interface Figures {
  /** Share of autosomal (chromosomes 1 to 38) markers that are readable. */
  callRate: number;
  /** Share of readable autosomal markers with two different letters. */
  heterozygosity: number;
  /** Share of the autosomal marker span that lies in long runs of identical letters. */
  froh: number;
  xHeterozygosity: number | null;
  yCallRate: number | null;
}

const AUTOSOMES = 38;
const X = 39;
const Y = 40;
const MIN_RUN_MARKERS = 25;
const MIN_RUN_BASES = 1_000_000;

const MISSING = 0;
const IDENTICAL = 1;
const DIFFERENT = 2;
const KIND = new Uint8Array(16);
PAIRS.forEach((pair, i) => (KIND[i + 1] = pair[0] === pair[1] ? IDENTICAL : DIFFERENT));

export function computeFigures(codes: Uint8Array, chrom: Uint8Array, pos: Uint32Array): Figures {
  let autosomal = 0;
  let readable = 0;
  let different = 0;
  let xReadable = 0;
  let xDifferent = 0;
  let yTotal = 0;
  let yReadable = 0;

  let current = 0;
  let first = 0;
  let last = 0;
  let span = 0;
  let inRuns = 0;
  let runMarkers = 0;
  let runStart = 0;
  let runEnd = 0;
  const endRun = () => {
    if (runMarkers >= MIN_RUN_MARKERS && runEnd - runStart >= MIN_RUN_BASES) {
      inRuns += runEnd - runStart;
    }
    runMarkers = 0;
  };

  for (let i = 0; i < codes.length; i++) {
    const c = chrom[i];
    const kind = KIND[codes[i]];
    if (c <= AUTOSOMES) {
      if (c !== current) {
        endRun();
        span += last - first;
        current = c;
        first = pos[i];
      }
      last = pos[i];
      autosomal++;
      if (kind === IDENTICAL) {
        readable++;
        if (runMarkers++ === 0) runStart = pos[i];
        runEnd = pos[i];
      } else if (kind === DIFFERENT) {
        readable++;
        different++;
        endRun();
      }
    } else if (c === X) {
      if (kind !== MISSING) xReadable++;
      if (kind === DIFFERENT) xDifferent++;
    } else if (c === Y) {
      yTotal++;
      if (kind !== MISSING) yReadable++;
    }
  }
  endRun();
  span += last - first;

  return {
    callRate: autosomal ? readable / autosomal : 0,
    heterozygosity: readable ? different / readable : 0,
    froh: span ? inRuns / span : 0,
    xHeterozygosity: xReadable ? xDifferent / xReadable : null,
    yCallRate: yTotal ? yReadable / yTotal : null,
  };
}

/** The sex the DNA shows, or null if the X and Y figures do not clearly say. */
export function dnaSex(f: Figures): "male" | "female" | null {
  const { xHeterozygosity: x, yCallRate: y } = f;
  if (x === null || y === null) return null;
  if (x < 0.02 && y >= 0.9) return "male";
  if (x > 0.05 && y < 0.5) return "female";
  return null;
}
