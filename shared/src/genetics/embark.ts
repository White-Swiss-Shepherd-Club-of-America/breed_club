/**
 * Embark raw data (.tped): one marker per line, six columns separated by spaces or tabs:
 * chromosome, marker name, 0, position, letter, letter.
 */
import { encodePair } from "./codes.js";
import type { MarkerList } from "./marker-list.js";

export interface ParsedDna {
  lab: "embark";
  sampleNumber: string | null;
  markers: MarkerList;
  codes: Uint8Array;
}

type DnaFileErrorCode =
  | "NOT_TPED"
  | "NO_TPED_IN_ZIP"
  | "MULTIPLE_TPED"
  | "TOO_FEW_MARKERS"
  | "BAD_ROW"
  | "DUPLICATE_MARKER";

export class DnaFileError extends Error {
  constructor(
    public code: DnaFileErrorCode,
    message: string
  ) {
    super(message);
    this.name = "DnaFileError";
  }
}

const MIN_MARKERS = 10_000;
const AUTOSOMES = 38;
const MAX_CHROMOSOME = 42;

/** The value of the digits in text[start, end), or -1 if there is anything else there. */
function digits(text: string, start: number, end: number): number {
  let value = 0;
  for (let i = start; i < end; i++) {
    const d = text.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return -1;
    value = value * 10 + d;
  }
  return end > start ? value : -1;
}

const isLetter = (text: string) => /^[A-Za-z0]$/.test(text);

export function parseTped(bytes: Uint8Array, sampleNumber: string | null): ParsedDna {
  const text = new TextDecoder().decode(bytes);

  let capacity = 1;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) capacity++;
  const chrom = new Uint8Array(capacity);
  const pos = new Uint32Array(capacity);
  const codes = new Uint8Array(capacity);
  const names: string[] = [];

  const starts = new Array<number>(6);
  const ends = new Array<number>(6);
  let count = 0;
  let sorted = true;

  for (let lineStart = 0, line = 1; lineStart < text.length; line++) {
    let lineEnd = text.indexOf("\n", lineStart);
    if (lineEnd < 0) lineEnd = text.length;

    let columns = 0;
    let inColumn = false;
    for (let i = lineStart; i <= lineEnd; i++) {
      const c = i < lineEnd ? text.charCodeAt(i) : 32;
      const space = c === 32 || c === 9 || c === 13;
      if (space && inColumn) {
        if (columns < 6) ends[columns] = i;
        columns++;
      } else if (!space && !inColumn && columns < 6) {
        starts[columns] = i;
      }
      inColumn = !space;
    }
    lineStart = lineEnd + 1;
    if (columns === 0) continue;
    const unended = lineEnd === text.length;

    const chromosome = columns === 6 ? digits(text, starts[0], ends[0]) : -1;
    const position = columns === 6 ? digits(text, starts[3], ends[3]) : -1;
    const first = columns === 6 ? text.slice(starts[4], ends[4]) : "";
    const second = columns === 6 ? text.slice(starts[5], ends[5]) : "";

    // The first line decides whether this is a .tped at all. (A .tfam also has six columns.)
    if (
      count === 0 &&
      (position < 0 || text.slice(starts[2], ends[2]) !== "0" || !isLetter(first) || !isLetter(second))
    ) {
      throw new DnaFileError("NOT_TPED", "This is not a .tped file.");
    }
    if (
      chromosome < 1 ||
      chromosome > MAX_CHROMOSOME ||
      position < 0 ||
      position > 0xffffffff ||
      first.length !== 1 ||
      second.length !== 1
    ) {
      // A cut-off download stops in the middle of a line.
      if (unended) {
        throw new DnaFileError("TOO_FEW_MARKERS", "The .tped ends part way through a line.");
      }
      throw new DnaFileError("BAD_ROW", `Line ${line} of the .tped is not a valid marker.`);
    }

    const name = text.slice(starts[1], ends[1]);
    chrom[count] = chromosome;
    pos[count] = position;
    codes[count] = encodePair(first, second);
    names.push(name);
    if (sorted && count > 0) {
      const p = count - 1;
      sorted =
        chrom[p] < chromosome ||
        (chrom[p] === chromosome && (pos[p] < position || (pos[p] === position && names[p] < name)));
    }
    count++;
  }

  if (count === 0) throw new DnaFileError("NOT_TPED", "The file is empty.");
  if (count < MIN_MARKERS) {
    throw new DnaFileError("TOO_FEW_MARKERS", `The file has only ${count} markers.`);
  }
  // A cut-off download loses the later chromosomes.
  const seen = new Set(chrom.subarray(0, count));
  for (let c = 1; c <= AUTOSOMES; c++) {
    if (!seen.has(c)) {
      throw new DnaFileError("TOO_FEW_MARKERS", `The file has no markers on chromosome ${c}.`);
    }
  }
  if (new Set(names).size !== count) {
    throw new DnaFileError("DUPLICATE_MARKER", "The file lists a marker more than once.");
  }

  const result: ParsedDna = {
    lab: "embark",
    sampleNumber,
    markers: { chrom: chrom.slice(0, count), pos: pos.slice(0, count), names },
    codes: codes.slice(0, count),
  };
  if (sorted) return result;

  const order = Array.from({ length: count }, (_, i) => i).sort(
    (a, b) => chrom[a] - chrom[b] || pos[a] - pos[b] || (names[a] < names[b] ? -1 : 1)
  );
  order.forEach((from, to) => {
    result.markers.chrom[to] = chrom[from];
    result.markers.pos[to] = pos[from];
    result.codes[to] = codes[from];
  });
  result.markers.names = order.map((i) => names[i]);
  return result;
}
