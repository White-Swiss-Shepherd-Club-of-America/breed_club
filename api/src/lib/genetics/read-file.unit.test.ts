import { describe, expect, it } from "vitest";
import { zipSync } from "fflate";
import {
  decodeChromPos,
  encodeChromPos,
  encodePair,
  markerListChecksum,
  pack,
  readDnaFile,
  reduceCodes,
  unpack,
} from "@breed-club/shared/genetics";
import { syntheticDog, toTped } from "../../test/synthetic-dna.js";

const utf8 = (text: string) => new TextEncoder().encode(text);
const dog = syntheticDog({ seed: 1 });
const tped = toTped(dog);
const lines = tped.trimEnd().split("\n");
const file = (rows: string[]) => utf8(rows.join("\n") + "\n");
const rejects = (bytes: Uint8Array, filename: string, code: string) =>
  expect(() => readDnaFile(bytes, filename)).toThrow(
    expect.objectContaining({ name: "DnaFileError", code })
  );

describe("genotype codes", () => {
  it("packs and unpacks odd-length data", () => {
    const codes = Uint8Array.from([0, 1, 6, 13, 10]);
    expect(pack(codes)).toEqual(Uint8Array.from([0x10, 0xd6, 0x0a]));
    expect(unpack(pack(codes), 5)).toEqual(codes);
  });

  it("gives every pair its code", () => {
    const pairs = ["AA", "CC", "GG", "TT", "AC", "AG", "AT", "CG", "CT", "GT", "II", "DD", "DI"];
    expect(pairs.map(([a, b]) => encodePair(a, b))).toEqual(pairs.map((_, i) => i + 1));
  });

  it("ignores letter order and treats unreadable letters as missing", () => {
    expect(encodePair("G", "A")).toBe(6);
    expect(encodePair("0", "A")).toBe(0);
    expect(encodePair("A", "0")).toBe(0);
    expect(encodePair("A", "I")).toBe(0);
    expect(encodePair("N", "N")).toBe(0);
    expect(encodePair("I", "D")).toBe(13);
  });
});

describe("marker lists", () => {
  it("round-trips chromosomes and positions from unaligned bytes", () => {
    const bytes = encodeChromPos(dog.markers);
    expect(bytes.length).toBe(dog.markers.chrom.length * 5);
    const shifted = new Uint8Array(bytes.length + 1);
    shifted.set(bytes, 1);
    const decoded = decodeChromPos(shifted.subarray(1));
    expect(decoded.chrom).toEqual(dog.markers.chrom);
    expect(decoded.pos).toEqual(dog.markers.pos);
  });

  it("writes positions little-endian after all chromosomes", () => {
    const bytes = encodeChromPos({
      chrom: Uint8Array.from([1, 2]),
      pos: Uint32Array.from([0x01020304, 5]),
      names: ["a", "b"],
    });
    expect(bytes).toEqual(Uint8Array.from([1, 2, 4, 3, 2, 1, 5, 0, 0, 0]));
  });

  it("reduces a large-chip dog to the small chip's markers", () => {
    const large = syntheticDog({ seed: 2, markers: 60_000 });
    const small = syntheticDog({ seed: 2, markers: 20_000 });
    expect(large.codes.length).toBe(60_000);
    expect(reduceCodes(large.codes, large.markers, small.markers)).toEqual(small.codes);
  });

  it("marks markers the source does not have as missing", () => {
    const from = { chrom: Uint8Array.from([1, 2]), pos: Uint32Array.from([20, 10]) };
    const to = { chrom: Uint8Array.from([1, 1, 2, 3]), pos: Uint32Array.from([10, 20, 10, 10]) };
    expect(reduceCodes(Uint8Array.from([4, 5]), from, to)).toEqual(Uint8Array.from([0, 4, 5, 0]));
  });

  it("gives the same checksum whatever order the rows are in", async () => {
    const reversed = readDnaFile(file([...lines].reverse()), "1.tped");
    expect(reversed.codes).toEqual(dog.codes);
    const checksum = await markerListChecksum(dog.markers);
    expect(checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(await markerListChecksum(reversed.markers)).toBe(checksum);
  });

  it("changes the checksum when a name changes", async () => {
    const names = [...dog.markers.names];
    names[0] = "other";
    expect(await markerListChecksum({ ...dog.markers, names })).not.toBe(
      await markerListChecksum(dog.markers)
    );
  });
});

describe("readDnaFile", () => {
  it("reads a .tped", () => {
    const dna = readDnaFile(utf8(tped), "31000000000001.tped");
    expect(dna.lab).toBe("embark");
    expect(dna.sampleNumber).toBe("31000000000001");
    expect(dna.markers).toEqual(dog.markers);
    expect(dna.codes).toEqual(dog.codes);
  });

  it.each(["rex.tped", "123456789.tped", "31000000000001 (1).tped"])(
    "has no sample number when the file is named %s",
    (name) => {
      expect(readDnaFile(utf8(tped), name).sampleNumber).toBeNull();
    }
  );

  it.each([
    ["Windows line endings", tped.replaceAll("\n", "\r\n")],
    ["tabs", tped.replaceAll(" ", "\t")],
    ["a byte order mark, blank lines and no final newline", "\ufeff\n" + tped.replace("\n", "\n\n").trimEnd()],
  ])("reads %s identically", (_, text) => {
    const dna = readDnaFile(utf8(text), "1.tped");
    expect(dna.codes).toEqual(dog.codes);
    expect(dna.markers).toEqual(dog.markers);
  });

  it("reads a zip and ignores macOS extras", () => {
    const zip = zipSync({
      "d/31000000000001.tped": utf8(tped),
      "d/31000000000001.tfam": utf8("x"),
      "d/._31000000000001.tped": utf8("junk"),
      "__MACOSX/d/31000000000001.tped": utf8("junk"),
    });
    const dna = readDnaFile(zip, "dog.zip");
    expect(dna.codes).toEqual(dog.codes);
    expect(dna.sampleNumber).toBe("31000000000001");
  });

  it("rejects a zip without a .tped", () => {
    rejects(zipSync({ "d/1.tfam": utf8("x") }), "dog.zip", "NO_TPED_IN_ZIP");
  });

  it("rejects a zip with two .tped files", () => {
    rejects(zipSync({ "1.tped": utf8(tped), "2.tped": utf8(tped) }), "dog.zip", "MULTIPLE_TPED");
  });

  it("rejects a cut-off zip", () => {
    const zip = zipSync({ "1.tped": utf8(tped) });
    rejects(zip.subarray(0, zip.length / 2), "dog.zip", "NOT_TPED");
  });

  it("refuses a .tped that expands past 50 MB", () => {
    const zip = zipSync({ "1.tped": new Uint8Array(50 * 1024 * 1024 + 1) }, { level: 1 });
    expect(() => readDnaFile(zip, "dog.zip")).toThrow(/50 MB/);
  });

  it.each([
    ["1.tfam", "S1 S1 0 0 2 -9\n", "NOT_TPED"],
    ["1.tfam", "S1 S1 0 0 1 1\n", "NOT_TPED"],
    ["genome.txt", "# rsid\tchromosome\tposition\tgenotype\nrs1\t1\t100\tAA\n", "NOT_TPED"],
    ["empty.tped", "\n\n", "NOT_TPED"],
    ["1.tped", "1 m1 0 100 A A\n", "TOO_FEW_MARKERS"],
  ])("rejects %s containing %j", (name, text, code) => {
    rejects(utf8(text), name, code);
  });

  it.each([
    ["five columns", "1 bad 0 100 A"],
    ["seven columns", "1 bad 0 100 A A A"],
    ["chromosome 0", "0 bad 0 100 A A"],
    ["chromosome 43", "43 bad 0 100 A A"],
    ["a lettered chromosome", "X bad 0 100 A A"],
    ["a non-numeric position", "1 bad 0 1e5 A A"],
    ["a position past 32 bits", "1 bad 0 4294967296 A A"],
    ["a two-letter allele", "1 bad 0 100 AA A"],
  ])("rejects a row with %s inside a valid file", (_, row) => {
    rejects(file([...lines.slice(0, 500), row, ...lines.slice(500)]), "1.tped", "BAD_ROW");
  });

  it("rejects a marker listed twice", () => {
    rejects(file([...lines, lines[0]]), "1.tped", "DUPLICATE_MARKER");
  });

  it("rejects fewer than 10,000 markers", () => {
    const small = syntheticDog({ seed: 1, markers: 9_999 });
    rejects(utf8(toTped(small)), "1.tped", "TOO_FEW_MARKERS");
    const enough = syntheticDog({ seed: 1, markers: 10_000 });
    expect(readDnaFile(utf8(toTped(enough)), "1.tped").codes.length).toBe(10_000);
  });

  it("rejects a cut-off download that lacks later chromosomes", () => {
    const kept = lines.filter((line) => parseInt(line, 10) < 30);
    expect(kept.length).toBeGreaterThan(10_000);
    rejects(file(kept), "1.tped", "TOO_FEW_MARKERS");
  });

  it.each([
    ["inside a column", "38 cut 0 1"],
    ["between columns", "38 cut 0 100 A"],
    ["with a column mangled", "38 cut 0 100 A AA"],
  ])("calls a download cut off %s incomplete", (_, last) => {
    rejects(utf8(`${tped}${last}`), "1.tped", "TOO_FEW_MARKERS");
    // With its line ending, the same row is a bad row.
    rejects(utf8(`${tped}${last}\n`), "1.tped", "BAD_ROW");
  });

  it("accepts a file without chromosomes 39 to 42", () => {
    const autosomes = lines.filter((line) => parseInt(line, 10) <= 38);
    expect(readDnaFile(file(autosomes), "1.tped").codes.length).toBe(autosomes.length);
  });
});
