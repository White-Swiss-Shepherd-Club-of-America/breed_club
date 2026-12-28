/** Comparing dogs marker by marker, and checking claimed parents, on chromosomes 1 to 38. */
import { PAIRS } from "./codes.js";

export interface Comparison {
  /** Markers both dogs have. */
  compared: number;
  /** Letters in common, as a percentage of the two per marker. */
  sharedPct: number;
  /** Percentage of markers with no letter in common. */
  oppositePct: number;
}

export type ParentVerdict = "consistent" | "unclear" | "mismatch" | "insufficient";

const AUTOSOMES = 38;
const MIN_COMPARED = 10_000;
/** Opposite percentages: below the first is consistent, above the second is a mismatch. */
export const CONSISTENT_BELOW = 0.1;
export const MISMATCH_ABOVE = 0.3;
/** Above this, the listed parents cannot both be right, or a file is mixed up. */
export const TRIO_LIMIT_PCT = 0.3;
/** The longest note a reviewer can leave on a parent check. */
export const REVIEW_NOTE_MAX = 2000;

/** Letters in common for two codes (a << 4 | b), or NOT_COMPARED if either is missing. */
const NOT_COMPARED = 3;
const SHARED = new Uint8Array(16 * 16).fill(NOT_COMPARED);
/** For child << 8 | sire << 4 | dam: 0 if any is missing, else POSSIBLE or IMPOSSIBLE. */
const POSSIBLE = 1;
const IMPOSSIBLE = 2;
const TRIO = new Uint8Array(16 * 16 * 16);

PAIRS.forEach(([x, y], a) => {
  PAIRS.forEach((other, b) => {
    // Each of the other genotype's letters can be matched once.
    const rest = other.replace(x, "").replace(y, "");
    SHARED[((a + 1) << 4) | (b + 1)] = 2 - rest.length;
  });
  PAIRS.forEach((sire, s) => {
    PAIRS.forEach((dam, d) => {
      const possible =
        (sire.includes(x) && dam.includes(y)) || (sire.includes(y) && dam.includes(x));
      TRIO[((a + 1) << 8) | ((s + 1) << 4) | (d + 1)] = possible ? POSSIBLE : IMPOSSIBLE;
    });
  });
});

export function compareDogs(a: Uint8Array, b: Uint8Array, chrom: Uint8Array): Comparison {
  let compared = 0;
  let shared = 0;
  let opposite = 0;
  for (let i = 0; i < a.length; i++) {
    const letters = SHARED[(a[i] << 4) | b[i]];
    if (letters === NOT_COMPARED || chrom[i] > AUTOSOMES) continue;
    compared++;
    shared += letters;
    if (letters === 0) opposite++;
  }
  return {
    compared,
    sharedPct: compared ? (50 * shared) / compared : 0,
    oppositePct: compared ? (100 * opposite) / compared : 0,
  };
}

export function parentVerdict({ compared, oppositePct }: Comparison): ParentVerdict {
  if (compared < MIN_COMPARED) return "insufficient";
  if (oppositePct < CONSISTENT_BELOW) return "consistent";
  return oppositePct > MISMATCH_ABOVE ? "mismatch" : "unclear";
}

/**
 * Whether a flagged check is down to the two parents together: a pair that fits
 * on its own is only called unclear when the sire and dam cannot both be right.
 */
export function flaggedByTrio(verdict: ParentVerdict, oppositePct: number): boolean {
  return verdict === "unclear" && oppositePct < CONSISTENT_BELOW;
}

/** Percentage of markers where the child cannot have one letter from each claimed parent. */
export function trioMismatchPct(
  child: Uint8Array,
  sire: Uint8Array,
  dam: Uint8Array,
  chrom: Uint8Array
): number {
  let compared = 0;
  let impossible = 0;
  for (let i = 0; i < child.length; i++) {
    const result = TRIO[(child[i] << 8) | (sire[i] << 4) | dam[i]];
    if (result === 0 || chrom[i] > AUTOSOMES) continue;
    compared++;
    if (result === IMPOSSIBLE) impossible++;
  }
  return compared ? (100 * impossible) / compared : 0;
}
