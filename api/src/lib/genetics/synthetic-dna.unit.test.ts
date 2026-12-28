import { describe, expect, it } from "vitest";
import { reduceCodes } from "@breed-club/shared/genetics";
import { syntheticDog, type SyntheticDog } from "../../test/synthetic-dna.js";

const sire = syntheticDog({ seed: 10, sex: "male" });
const dam = syntheticDog({ seed: 11, sex: "female" });

// Reporting every marker gives the chromosome of each haplotype entry.
const universeChrom = syntheticDog({ seed: 10, markers: 240_000 }).markers.chrom;

const on = (dog: SyntheticDog, chrom: number) =>
  Array.from(dog.codes).filter((_, i) => dog.markers.chrom[i] === chrom);
const homozygous = (code: number) => (code >= 1 && code <= 4) || code === 11 || code === 12;
const heterozygosity = (codes: number[]) =>
  codes.filter((c) => !homozygous(c)).length / codes.length;

describe("syntheticDog", () => {
  it("has 20,000 markers on chromosomes 1 to 42 in file order, about 2.2 Gb of autosome", () => {
    const { chrom, pos, names } = sire.markers;
    expect(chrom.length).toBe(20_000);
    expect(new Set(names).size).toBe(20_000);
    expect(new Set(chrom).size).toBe(42);
    const lengths = new Array<number>(43).fill(0);
    for (let i = 0; i < chrom.length; i++) {
      if (i > 0) {
        expect(chrom[i] > chrom[i - 1] || (chrom[i] === chrom[i - 1] && pos[i] > pos[i - 1])).toBe(true);
      }
      lengths[chrom[i]] = pos[i];
    }
    const autosomal = lengths.slice(1, 39).reduce((a, b) => a + b, 0);
    expect(autosomal).toBeGreaterThan(2.1e9);
    expect(autosomal).toBeLessThan(2.3e9);
  });

  it("uses one marker map for every seed and different genotypes for each", () => {
    expect(dam.markers).toEqual(sire.markers);
    expect(dam.codes).not.toEqual(sire.codes);
    expect(syntheticDog({ seed: 10, sex: "male" }).codes).toEqual(sire.codes);
  });

  it("picks a sex from the seed", () => {
    const sexes = [1, 2, 3, 4, 5, 6, 7, 8].map((seed) => syntheticDog({ seed }).sex);
    expect(new Set(sexes)).toEqual(new Set(["male", "female"]));
    expect(syntheticDog({ seed: 1 }).sex).toBe(sexes[0]);
  });

  it("gives males one X and a Y, and females two X and no Y", () => {
    expect(on(sire, 39).every(homozygous)).toBe(true);
    expect(on(sire, 40).every(homozygous)).toBe(true);
    expect(heterozygosity(on(dam, 39))).toBeGreaterThan(0.09);
    expect(on(dam, 40).every((c) => c === 0)).toBe(true);
  });

  it("passes on autosomes from both parents in long blocks", () => {
    let switches = 0;
    let impossible = 0;
    const children = 10;
    for (let seed = 100; seed < 100 + children; seed++) {
      const child = syntheticDog({ seed, parents: [sire, dam] });
      [dam, sire].forEach((parent, side) => {
        let chrom = 0;
        let from = -1;
        const universe = parent.haplotypes[0].length;
        for (let u = 0; u < universe; u++) {
          const [a, b] = [parent.haplotypes[0][u], parent.haplotypes[1][u]];
          const c = child.haplotypes[side][u];
          const at = universeChrom[u];
          if (at > 38) break;
          if (at !== chrom) [chrom, from] = [at, -1];
          if (a === b) {
            if (c !== a) impossible++;
            continue;
          }
          const source = c === a ? 0 : 1;
          if (from >= 0 && source !== from) switches++;
          from = source;
        }
      });
    }
    expect(impossible).toBe(0);
    // 2.2 Gb at one crossover per 100 Mb
    const perGamete = switches / (children * 2);
    expect(perGamete).toBeGreaterThan(18);
    expect(perGamete).toBeLessThan(26);
  });

  it("inherits sex chromosomes by the child's sex", () => {
    const son = syntheticDog({ seed: 20, sex: "male", parents: [sire, dam] });
    const daughter = syntheticDog({ seed: 20, sex: "female", parents: [sire, dam] });
    expect(on(son, 40)).toEqual(on(sire, 40));
    expect(on(son, 39).every(homozygous)).toBe(true);
    expect(on(daughter, 40).every((c) => c === 0)).toBe(true);
    // One of the daughter's X chromosomes is the sire's, unchanged.
    const sireX = on(sire, 39);
    const letters = ["", "AA", "CC", "GG", "TT", "AC", "AG", "AT", "CG", "CT", "GT"];
    on(daughter, 39).forEach((code, i) => {
      if (sireX[i] >= 1 && sireX[i] <= 4) expect(letters[code]).toContain(letters[sireX[i]][0]);
    });
    expect(on(daughter, 42)).toEqual(on(dam, 42));
  });

  it("does not care which order parents of different sexes are given in", () => {
    const a = syntheticDog({ seed: 21, parents: [sire, dam] });
    expect(syntheticDog({ seed: 21, parents: [dam, sire] }).codes).toEqual(a.codes);
  });

  it("inherits the same way at any marker count", () => {
    const largeSire = syntheticDog({ seed: 10, sex: "male", markers: 60_000 });
    const largeDam = syntheticDog({ seed: 11, sex: "female", markers: 60_000 });
    const large = syntheticDog({ seed: 22, markers: 60_000, parents: [largeSire, largeDam] });
    const small = syntheticDog({ seed: 22, parents: [sire, dam] });
    expect(reduceCodes(large.codes, large.markers, small.markers)).toEqual(small.codes);
  });
});
