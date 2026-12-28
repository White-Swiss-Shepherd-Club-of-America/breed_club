import { describe, expect, it } from "vitest";
import {
  compareDogs,
  encodePair,
  flaggedByTrio,
  parentVerdict,
  trioMismatchPct,
} from "@breed-club/shared/genetics";
import {
  markerGenotypes,
  random,
  syntheticDog,
  type SyntheticDog,
} from "../../test/synthetic-dna.js";

/** Genotype codes from space-separated pairs; "00" is missing. */
const g = (pairs: string) =>
  Uint8Array.from(pairs.split(" "), (p) => encodePair(p[0], p[1]));
const autosomes = (n: number) => new Uint8Array(n).fill(1);

const compare = (a: string, b: string) => compareDogs(g(a), g(b), autosomes(g(a).length));

describe("compareDogs", () => {
  it.each([
    ["AA", "AA", 100, 0],
    ["AG", "AG", 100, 0],
    ["AA", "AG", 50, 0],
    ["AG", "GG", 50, 0],
    ["DI", "II", 50, 0],
    ["AA", "GG", 0, 100],
    ["AG", "CT", 0, 100],
  ])("%s against %s", (a, b, sharedPct, oppositePct) => {
    expect(compare(a, b)).toEqual({ compared: 1, sharedPct, oppositePct });
    expect(compare(b, a)).toEqual({ compared: 1, sharedPct, oppositePct });
  });

  it("uses only markers both dogs have, on chromosomes 1 to 38", () => {
    const chrom = Uint8Array.from([1, 2, 38, 38, 39, 40]);
    expect(compareDogs(g("AA 00 AA AA AA AA"), g("AA GG 00 GG GG GG"), chrom)).toEqual({
      compared: 2,
      sharedPct: 50,
      oppositePct: 50,
    });
  });

  it("gives 0 when there is nothing to compare", () => {
    const nothing = compare("AA 00", "00 AA");
    expect(nothing).toEqual({ compared: 0, sharedPct: 0, oppositePct: 0 });
    expect(parentVerdict(nothing)).toBe("insufficient");
  });

  it("scores a dog against itself as identical", () => {
    const d = syntheticDog({ seed: 1 });
    expect(compareDogs(d.codes, d.codes, d.markers.chrom)).toMatchObject({
      sharedPct: 100,
      oppositePct: 0,
    });
  });
});

describe("parentVerdict", () => {
  it.each([
    [0.09, "consistent"],
    [0.1, "unclear"],
    [0.3, "unclear"],
    [0.31, "mismatch"],
    [0.45, "mismatch"],
  ])("%s%% is %s", (oppositePct, verdict) => {
    expect(parentVerdict({ compared: 79_000, sharedPct: 80, oppositePct })).toBe(verdict);
  });

  it("needs 10,000 compared markers", () => {
    const at = (compared: number) => parentVerdict({ compared, sharedPct: 80, oppositePct: 0 });
    expect(at(9999)).toBe("insufficient");
    expect(at(10_000)).toBe("consistent");
  });
});

describe("trioMismatchPct", () => {
  const trio = (child: string, sire: string, dam: string) =>
    trioMismatchPct(g(child), g(sire), g(dam), autosomes(g(child).length));

  it.each([
    ["AA", "AG", "AA", 0],
    ["AG", "GG", "AA", 0],
    ["AG", "AA", "GG", 0],
    ["AG", "AG", "AG", 0],
    ["DI", "II", "DD", 0],
    ["AA", "GG", "AA", 100],
    ["AA", "AA", "GG", 100],
    ["AG", "AA", "AA", 100],
    ["GG", "AG", "AA", 100],
  ])("pup %s from %s and %s", (child, sire, dam, pct) => {
    expect(trio(child, sire, dam)).toBe(pct);
  });

  it("uses only autosomal markers readable in all three", () => {
    const chrom = Uint8Array.from([1, 1, 1, 1, 1, 39]);
    const child = g("AA AA 00 AA AA AA");
    const sire = g("GG AA GG 00 GG GG");
    const dam = g("AA AA GG GG 00 GG");
    expect(trioMismatchPct(child, sire, dam, chrom)).toBe(50);
    expect(trio("00", "AA", "AA")).toBe(0);
  });
});

/** The dog's codes with 0.05% of readable genotypes replaced by another of that marker's. */
function withErrors({ codes, markers }: SyntheticDog, seed: number): Uint8Array {
  const next = random(seed);
  return codes.map((code, i) => {
    if (code === 0 || next() >= 0.0005) return code;
    const others = markerGenotypes(markers.names[i]).filter((other) => other !== code);
    return others[Math.floor(next() * others.length)];
  });
}

describe("parent checks on a family", () => {
  it.each(Array.from({ length: 20 }, (_, i) => i))(
    "accepts the true sire and rejects his full brother (family %i)",
    (family) => {
      let seed = family * 10 + 100;
      const dog = (sex: "male" | "female", parents?: [SyntheticDog, SyntheticDog]) =>
        syntheticDog({ seed: seed++, sex, parents });
      const grandparents: [SyntheticDog, SyntheticDog] = [dog("male"), dog("female")];
      const sireDog = dog("male", grandparents);
      const brotherDog = dog("male", grandparents);
      const damDog = dog("female");
      const pupDog = dog("female", [sireDog, damDog]);
      const { chrom } = pupDog.markers;
      const [sire, brother, dam, pup] = [sireDog, brotherDog, damDog, pupDog].map((d, i) =>
        withErrors(d, family * 10 + i)
      );

      expect(parentVerdict(compareDogs(pup, sire, chrom))).toBe("consistent");
      expect(parentVerdict(compareDogs(pup, brother, chrom))).toBe("mismatch");
      expect(trioMismatchPct(pup, sire, dam, chrom)).toBeLessThan(0.5);
      expect(trioMismatchPct(pup, brother, dam, chrom)).toBeGreaterThan(1);
    }
  );
});

describe("flaggedByTrio", () => {
  it.each([
    ["unclear", 0, true],
    ["unclear", 0.099, true],
    ["unclear", 0.1, false],
    ["unclear", 0.2, false],
    ["mismatch", 0, false],
    ["mismatch", 4, false],
  ] as const)("%s at %s", (verdict, oppositePct, expected) => {
    expect(flaggedByTrio(verdict, oppositePct)).toBe(expected);
  });
});
