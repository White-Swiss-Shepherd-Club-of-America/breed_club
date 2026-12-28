/** The most markers one file may hold. */
export const MAX_MARKERS = 300_000;

/** Markers in canonical order: chromosome, then position, then name. */
export interface MarkerList {
  chrom: Uint8Array;
  pos: Uint32Array;
  names: string[];
}

type Locations = Pick<MarkerList, "chrom" | "pos">;

/** All chromosomes (one byte each), then all positions (four bytes each, little-endian). */
export function encodeChromPos(m: MarkerList): Uint8Array {
  const n = m.chrom.length;
  const bytes = new Uint8Array(n * 5);
  bytes.set(m.chrom);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < n; i++) view.setUint32(n + i * 4, m.pos[i], true);
  return bytes;
}

export function decodeChromPos(bytes: Uint8Array): Locations {
  const n = bytes.length / 5;
  // DataView, because bytes from a database may not be aligned.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pos = new Uint32Array(n);
  for (let i = 0; i < n; i++) pos[i] = view.getUint32(n + i * 4, true);
  return { chrom: new Uint8Array(bytes.subarray(0, n)), pos };
}

/** The codes for `to`'s markers, matched by chromosome and position; 0 where `from` has none. */
export function reduceCodes(codes: Uint8Array, from: Locations, to: Locations): Uint8Array {
  const reduced = new Uint8Array(to.chrom.length);
  let j = 0;
  for (let i = 0; i < reduced.length; i++) {
    const chrom = to.chrom[i];
    const pos = to.pos[i];
    while (from.chrom[j] < chrom || (from.chrom[j] === chrom && from.pos[j] < pos)) j++;
    if (from.chrom[j] === chrom && from.pos[j] === pos) reduced[i] = codes[j++];
  }
  return reduced;
}

/** SHA-256, in hex, of the encoded chromosomes and positions followed by the names. */
export async function markerListChecksum(m: MarkerList): Promise<string> {
  const locations = encodeChromPos(m);
  const names = new TextEncoder().encode(m.names.join("\n"));
  const data = new Uint8Array(locations.length + names.length);
  data.set(locations);
  data.set(names, locations.length);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}
