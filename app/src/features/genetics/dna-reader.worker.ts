/** Reads and packs a DNA file off the page's thread. One file per worker. */
import {
  DnaFileError,
  encodeChromPos,
  markerListChecksum,
  pack,
  readDnaFile,
  type DnaFileProblem,
} from "@breed-club/shared/genetics";

export interface DnaReadRequest {
  bytes: ArrayBuffer;
  filename: string;
}

export type DnaReadResult =
  | {
      ok: true;
      sampleNumber: string | null;
      markerCount: number;
      checksum: string;
      genotypes: Uint8Array<ArrayBuffer>;
      chromPos: Uint8Array<ArrayBuffer>;
      /** One marker name per line. */
      names: string;
    }
  | { ok: false; code: DnaFileProblem };

self.onmessage = async ({ data }: MessageEvent<DnaReadRequest>) => {
  let result: DnaReadResult;
  try {
    const dna = readDnaFile(new Uint8Array(data.bytes), data.filename);
    result = {
      ok: true,
      sampleNumber: dna.sampleNumber,
      markerCount: dna.codes.length,
      checksum: await markerListChecksum(dna.markers),
      genotypes: pack(dna.codes) as Uint8Array<ArrayBuffer>,
      chromPos: encodeChromPos(dna.markers) as Uint8Array<ArrayBuffer>,
      names: dna.markers.names.join("\n"),
    };
  } catch (error) {
    // Nothing is logged: an error could quote the file.
    result = { ok: false, code: error instanceof DnaFileError ? error.code : "UNREADABLE" };
  }
  self.postMessage(result);
};
