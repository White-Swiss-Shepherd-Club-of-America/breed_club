/** Reads an uploaded DNA file: a .tped on its own, or a zip holding one. */
import { unzipSync, type Unzipped } from "fflate";
import { DnaFileError, parseTped, type ParsedDna } from "./embark.js";

const MAX_TPED_BYTES = 50 * 1024 * 1024;

const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** The lab's sample number, unless the owner has renamed the file. */
function sampleNumber(path: string): string | null {
  const stem = basename(path).replace(/\.tped$/i, "");
  return /^\d{10,}$/.test(stem) ? stem : null;
}

function isTped(path: string): boolean {
  return (
    /\.tped$/i.test(path) && !basename(path).startsWith("._") && !/(^|\/)__MACOSX\//.test(path)
  );
}

function unzipTped(zip: Uint8Array): [path: string, bytes: Uint8Array] {
  let found = 0;
  let files: Unzipped;
  try {
    files = unzipSync(zip, {
      filter: (entry) => {
        if (!isTped(entry.name)) return false;
        if (entry.originalSize > MAX_TPED_BYTES) {
          throw new DnaFileError("NOT_TPED", "The .tped in the zip is larger than 50 MB.");
        }
        // Expand only the first; a second one is rejected below.
        return ++found === 1;
      },
    });
  } catch (error) {
    if (error instanceof DnaFileError) throw error;
    throw new DnaFileError("NOT_TPED", "The zip file could not be read.");
  }
  if (found > 1) throw new DnaFileError("MULTIPLE_TPED", "The zip holds more than one .tped.");
  const [entry] = Object.entries(files);
  if (!entry) throw new DnaFileError("NO_TPED_IN_ZIP", "There is no .tped in the zip.");
  return entry;
}

export function readDnaFile(bytes: Uint8Array, filename: string): ParsedDna {
  // A zip starts "PK"; a .tped starts with a chromosome number.
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    const [path, tped] = unzipTped(bytes);
    return parseTped(tped, sampleNumber(path));
  }
  return parseTped(bytes, sampleNumber(filename));
}
