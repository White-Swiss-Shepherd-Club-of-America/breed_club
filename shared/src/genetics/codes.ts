/** Genotype codes: the pair of letters at one marker, in four bits. 0 is missing. */
export const PAIRS = ["AA", "CC", "GG", "TT", "AC", "AG", "AT", "CG", "CT", "GT", "II", "DD", "DI"];
const CODES = new Map(PAIRS.map((pair, i) => [pair, i + 1]));

export function encodePair(a: string, b: string): number {
  return CODES.get(a < b ? a + b : b + a) ?? 0;
}

/** Two codes per byte, the first in the low half. */
export function pack(codes: Uint8Array): Uint8Array {
  const packed = new Uint8Array(Math.ceil(codes.length / 2));
  for (let i = 0; i < codes.length; i++) packed[i >> 1] |= codes[i] << ((i & 1) * 4);
  return packed;
}

export function unpack(packed: Uint8Array, count: number): Uint8Array {
  const codes = new Uint8Array(count);
  for (let i = 0; i < count; i++) codes[i] = (packed[i >> 1] >> ((i & 1) * 4)) & 0x0f;
  return codes;
}
