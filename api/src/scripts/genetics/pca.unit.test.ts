import { describe, expect, it } from "vitest";
import { encodePair } from "@breed-club/shared/genetics";
import { syntheticDog, type SyntheticDog } from "../../test/synthetic-dna.js";
import { alignAxes, fitAxes, leaveOneOut, project, selectMarkers, type Axes } from "./pca.js";
import { suggestFounders } from "./founders.js";

/** 40 founders in three groups. */
const GROUP_SIZES = [14, 13, 13];
const founders = GROUP_SIZES.flatMap((size, group) =>
  Array.from({ length: size }, (_, i) => syntheticDog({ seed: 1000 * (group + 1) + i, group }))
);
const groupOf = GROUP_SIZES.flatMap((size, group) => Array<number>(size).fill(group));
const dogs = founders.map((d) => d.codes);
const { chrom, pos } = founders[0].markers;
const markers = selectMarkers(dogs, chrom, pos);
const axes = fitAxes(dogs, markers);

type Point = number[];
const distance = (a: Point, b: Point) => Math.hypot(...a.map((v, k) => v - b[k]));
const center = (points: Point[]) =>
  [0, 1, 2].map((k) => points.reduce((sum, p) => sum + p[k], 0) / points.length);
const founderCenters = (points = axes.scores) =>
  GROUP_SIZES.map((_, group) => center(points.filter((_, i) => groupOf[i] === group)));
/** Founders as the map shows them. */
const scaledScores = (map: Axes, founderScale: number[]) =>
  map.scores.map((p) => p.map((v, k) => v * founderScale[k]));
function expectClose(actual: Point[], expected: Point[], within = 1e-5) {
  expect(actual).toHaveLength(expected.length);
  actual.forEach((p, i) => p.forEach((v, k) => expect(Math.abs(v - expected[i][k])).toBeLessThan(within)));
}

/** A copy of the founders in which some genotypes are unreadable. */
function withGaps(source: Uint8Array[]): Uint8Array[] {
  return source.map((codes, i) => codes.map((code, j) => ((i * 7 + j * 3) % 41 === 0 ? 0 : code)));
}

/** One-marker-per-column dogs from space-separated pairs; "00" is missing. */
const g = (pairs: string) => Uint8Array.from(pairs.split(" "), (p) => encodePair(p[0], p[1]));
const columns = (...cols: string[]) =>
  cols[0].split(" ").map((_, dog) => g(cols.map((c) => c.split(" ")[dog]).join(" ")));

describe("selectMarkers", () => {
  const twenty = (...pairs: [string, number][]) => pairs.flatMap(([p, n]) => Array<string>(n).fill(p)).join(" ");
  const good = twenty(["AA", 10], ["GG", 10]);
  const pick = (cols: string[], chroms = cols.map((_, i) => i + 1), positions = cols.map(() => 0)) =>
    selectMarkers(columns(...cols), Uint8Array.from(chroms), Uint32Array.from(positions));

  it("needs two letters, at most 5% missing and a rarer letter of at least 5%", () => {
    expect(
      pick([
        good,
        twenty(["AA", 20]), // one letter
        twenty(["AA", 10], ["GG", 9], ["00", 1]), // 5% missing
        twenty(["AA", 10], ["GG", 8], ["00", 2]), // 10% missing
        twenty(["AA", 18], ["AG", 2]), // rarer letter 5%
        twenty(["AA", 19], ["AG", 1]), // rarer letter 2.5%
        twenty(["AA", 10], ["GG", 9], ["CC", 1]), // three letters
        twenty(["II", 10], ["DD", 10]), // not a letter the map counts
      ])
    ).toEqual([0, 2, 4]);
  });

  it("uses chromosomes 1 to 38 only", () => {
    expect(pick([good, good, good, good], [1, 38, 39, 40])).toEqual([0, 1]);
  });

  it("keeps the first by position, then the next at least 50,000 bases on", () => {
    const positions = [120_000, 10_000, 59_999, 60_000, 109_999, 10_000];
    expect(pick(positions.map(() => good), [1, 1, 1, 1, 1, 2], positions)).toEqual([1, 3, 0, 5]);
  });
});

describe("fitAxes", () => {
  it("separates the groups", () => {
    const shown = scaledScores(axes, leaveOneOut(dogs, markers, axes).founderScale);
    const centers = founderCenters(shown);
    const between = Math.min(
      distance(centers[0], centers[1]),
      distance(centers[0], centers[2]),
      distance(centers[1], centers[2])
    );
    const within = Math.max(...shown.map((s, i) => distance(s, centers[groupOf[i]])));
    expect(between).toBeGreaterThan(3 * within);
  });

  it("projects a founder to its own score, gaps included", () => {
    expectClose(dogs.map((d) => project(d, markers, axes)), axes.scores);
    const gappy = withGaps(dogs);
    const fit = fitAxes(gappy, markers);
    expectClose(gappy.map((d) => project(d, markers, fit)), fit.scores);
  });

  it("keeps one scale for all axes and reports each one's share of the variance", () => {
    const squares = [0, 1, 2].map((k) => axes.scores.reduce((sum, s) => sum + s[k] ** 2, 0));
    // Total variance, from the genotype counts themselves.
    let total = 0;
    markers.forEach((marker, j) => {
      for (const codes of dogs) {
        const code = codes[marker];
        if (!code) continue;
        const count = code === axes.counted[j] ? 2 : code === axes.other[j] ? 0 : 1;
        total += (count - axes.means[j]) ** 2 / markers.length;
      }
    });
    [0, 1, 2].forEach((k) => expect(axes.varianceShare[k]).toBeCloseTo(squares[k] / total, 5));
    expect(axes.varianceShare[0]).toBeGreaterThanOrEqual(axes.varianceShare[1]);
    expect(axes.varianceShare[1]).toBeGreaterThanOrEqual(axes.varianceShare[2]);
  });

  it("gives the same map each time, with each axis's largest weight positive", () => {
    expect(fitAxes(dogs, markers)).toEqual(axes);
    for (const weights of axes.weights) {
      expect(Math.max(...weights)).toBe(Math.max(...weights.map(Math.abs)));
    }
  });

  it("counts a missing genotype or an unfamiliar letter as the average", () => {
    const four = columns("AA AG GG GG", "CC CC TT CT", "AA GG AA GG");
    const small = fitAxes(four, [0, 1, 2]);
    expect(Array.from(small.means)).toEqual([0.75, 1.25, 1]);
    const at = (pairs: string) => project(g(pairs), [0, 1, 2], small);
    const missing = at("00 CC AA");
    for (const unfamiliar of ["CC", "AC", "GT", "II"]) {
      expect(at(`${unfamiliar} CC AA`)).toEqual(missing);
    }
    expect(at("GG CC AA")).not.toEqual(missing);
    expectClose([at("00 00 00")], [[0, 0, 0]]);
  });

  it("refuses too few dogs or nothing to tell them apart", () => {
    expect(() => fitAxes(dogs.slice(0, 3), markers)).toThrow("at least 4 dogs");
    expect(() => fitAxes(dogs, [])).toThrow("No usable markers");
    expect(() => fitAxes([dogs[0], dogs[0], dogs[0], dogs[0]], markers)).toThrow("No usable markers");
  });
});

describe("leaveOneOut", () => {
  const result = leaveOneOut(dogs, markers, axes);
  const newcomers = [0, 1, 2].map((group) =>
    Array.from({ length: 10 }, (_, i) =>
      project(syntheticDog({ seed: 5000 + 100 * group + i, group }).codes, markers, axes)
    )
  );
  const spread = (points: Point[], k: number) => {
    const middle = center(points)[k];
    return Math.sqrt(points.reduce((sum, p) => sum + (p[k] - middle) ** 2, 0) / points.length);
  };

  it("pulls founders in to where new dogs of their group land", () => {
    console.log("40 founders, three groups", { markers: markers.length, ...result });
    expect(result.founderScale[0]).toBeGreaterThan(0.5);
    expect(result.founderScale[0]).toBeLessThan(1);
    expect(result.medianError).toBeGreaterThan(0);
    expect(result.medianError).toBeLessThan(0.5);
    const unscaled = founderCenters();
    const scaled = founderCenters(scaledScores(axes, result.founderScale));
    newcomers.forEach((placed, group) => {
      expect(distance(center(placed), scaled[group])).toBeLessThan(
        distance(center(placed), unscaled[group])
      );
    });
  });

  it("flattens an axis with no real structure instead of flinging dogs about", () => {
    // Three groups need only two axes, so the third is noise among the founders.
    expect(result.founderScale[2]).toBeLessThan(0.2);
    const founderPoints = scaledScores(axes, result.founderScale);
    const newPoints = newcomers.flat();
    const across = spread(founderPoints, 0);
    expect(spread(founderPoints, 2)).toBeLessThan(0.1 * across);
    expect(spread(newPoints, 2)).toBeLessThan(0.1 * across);
    const reach = Math.max(...founderPoints.map((p) => Math.hypot(...p)));
    for (const p of newPoints) expect(Math.hypot(...p)).toBeLessThan(1.5 * reach);
  });

  it("keeps every axis when all three are real, with new dogs spread like the founders", () => {
    const family = (group: number, seed: number, size: number) =>
      Array.from({ length: size }, (_, i) => syntheticDog({ seed: seed + i, group }).codes);
    const four = [0, 1, 2, 3].flatMap((group) => family(group, 2000 * (group + 1), 10));
    const chosen = selectMarkers(four, chrom, pos);
    const fit = fitAxes(four, chosen);
    const { founderScale } = leaveOneOut(four, chosen, fit);
    console.log("40 founders, four groups", { founderScale });
    const shown = scaledScores(fit, founderScale);
    const later = [0, 1, 2, 3].flatMap((group) =>
      family(group, 9000 + 100 * group, 10).map((codes) => project(codes, chosen, fit))
    );
    [0, 1, 2].forEach((k) => {
      expect(founderScale[k]).toBeGreaterThan(0.5);
      expect(spread(later, k) / spread(shown, k)).toBeGreaterThan(0.85);
      expect(spread(later, k) / spread(shown, k)).toBeLessThan(1.15);
    });
  });

  it("measures the axes as they are after alignment", () => {
    const moved = (p: Point) => [-p[0], p[2], p[1]];
    const aligned = alignAxes(axes, axes.scores.map(moved));
    const after = leaveOneOut(dogs, markers, aligned);
    const { founderScale } = result;
    expectClose([after.founderScale], [[founderScale[0], founderScale[2], founderScale[1]]]);
    expect(after.medianError).toBeCloseTo(result.medianError, 5);
  });

  it("agrees with refitting from scratch without each founder", () => {
    const gappy = withGaps(dogs.filter((_, i) => i % 3 === 0));
    const few = markers.filter((_, j) => j % 8 === 0);
    const full = fitAxes(gappy, few);
    const placed = gappy.map((left, out) => {
      const rest = <T>(list: T[]) => list.filter((_, i) => i !== out);
      const target = rest(full.scores);
      const refit = alignAxes(fitAxes(rest(gappy), few), target);
      // The refit is centred on the remaining founders, wherever they sit on the full map.
      const origin = center(target);
      return project(left, few, refit).map((v, k) => v + origin[k]);
    });
    const scale = [0, 1, 2].map((k) => {
      const slope =
        placed.reduce((sum, p, i) => sum + p[k] * full.scores[i][k], 0) /
        full.scores.reduce((sum, s) => sum + s[k] ** 2, 0);
      return Math.min(1, Math.max(0, slope));
    });
    const median = (values: number[]) => {
      const sorted = [...values].sort((a, b) => a - b);
      return (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2;
    };
    const error = median(
      placed.map((p, i) => distance(full.scores[i].map((v, k) => v * scale[k]), p))
    );
    const fast = leaveOneOut(gappy, few, full);
    expectClose([fast.founderScale], [scale], 1e-4);
    expect(fast.medianError).toBeCloseTo(error / median(placed.map((p) => Math.hypot(...p))), 4);
  });

  it("copes with the smallest founding group", () => {
    const four = dogs.slice(0, 4);
    const { founderScale, medianError } = leaveOneOut(four, markers, fitAxes(four, markers));
    expect([...founderScale, medianError].every(Number.isFinite)).toBe(true);
    expect(() => leaveOneOut(dogs.slice(0, 3), markers, axes)).toThrow("at least 4 dogs");
  });

  it("refuses founders that all land at the center", () => {
    const same = Array<Uint8Array>(4).fill(g("AC AC"));
    const fit = fitAxes(columns("AA CC AA CC", "AA CC AA CC"), [0, 1]);
    // No fit of real dogs does this, so the founders' positions are zeroed by hand.
    const flat = { ...fit, scores: fit.scores.map(() => [0, 0, 0]) };
    expect(() => leaveOneOut(same, [0, 1], flat)).toThrow("barely differ");
  });
});

describe("alignAxes", () => {
  /** The same map with the first axis flipped and the other two swapped. */
  const moved = (p: Point) => [-p[0], p[2], p[1]];
  const previous: Axes = {
    ...axes,
    weights: [axes.weights[0].map((w) => -w), axes.weights[2], axes.weights[1]],
    scores: axes.scores.map(moved),
    varianceShare: [axes.varianceShare[0], axes.varianceShare[2], axes.varianceShare[1]],
  };

  it("lines a refit up with the previous map", () => {
    const aligned = alignAxes(previous, axes.scores);
    expectClose(aligned.scores, axes.scores);
    const extra = syntheticDog({ seed: 77, group: 1 }).codes;
    expectClose([project(extra, markers, aligned)], [project(extra, markers, axes)]);
    expectClose([aligned.varianceShare], [axes.varianceShare]);
  });

  it("finds the same rotation wherever the target is centred, and stays on its own center", () => {
    const shifted = axes.scores.map((p) => [p[0] + 3, p[1] - 2, p[2] + 1]);
    expectClose(alignAxes(previous, shifted).scores, axes.scores);
  });
});

describe("suggestFounders", () => {
  const sire = syntheticDog({ seed: 1, sex: "male" });
  const dam = syntheticDog({ seed: 2, sex: "female" });
  const pup = syntheticDog({ seed: 3, parents: [sire, dam] });
  const other = syntheticDog({ seed: 4 });
  const named = (list: [string, SyntheticDog][]) => list.map(([id, d]) => ({ id, codes: d.codes }));

  it("keeps one dog from each close pair", () => {
    const kept = suggestFounders(named([["pup", pup], ["sire", sire], ["other", other]]), chrom);
    expect(kept).toEqual(["other", "pup"]);
  });

  it("drops the dog in the most close pairs, keeping its relatives", () => {
    const kept = suggestFounders(named([["a-pup", pup], ["b", sire], ["c", dam]]), chrom);
    expect(kept).toEqual(["b", "c"]);
  });

  it("breaks ties by id, whatever order the dogs arrive in", () => {
    const list = named([["y", sire], ["x", pup]]);
    expect(suggestFounders(list, chrom)).toEqual(["x"]);
    expect(suggestFounders([...list].reverse(), chrom)).toEqual(["x"]);
  });
});
