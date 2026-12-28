import { describe, expect, it } from "vitest";
import {
  computeFigures,
  dnaSex,
  encodePair,
  METHOD_VERSION,
  type Figures,
} from "@breed-club/shared/genetics";
import { syntheticDog } from "../../test/synthetic-dna.js";

const AA = encodePair("A", "A");
const AG = encodePair("A", "G");

type Marker = [code: number, pos: number, chrom?: number];

const figuresOf = (markers: Marker[]) =>
  computeFigures(
    Uint8Array.from(markers, (m) => m[0]),
    Uint8Array.from(markers, (m) => m[2] ?? 1),
    Uint32Array.from(markers, (m) => m[1])
  );

/** `count` AA markers from `from` to exactly `to`. */
const stretch = (count: number, from: number, to: number, chrom = 1): Marker[] =>
  Array.from({ length: count }, (_, i) => [
    AA,
    from + Math.round(((to - from) * i) / (count - 1)),
    chrom,
  ]);

/** The froh of `inside` on a 10 Mb chromosome with a two-letter marker at each end. */
const framed = (inside: Marker[]) => figuresOf([[AG, 0], ...inside, [AG, 10_000_000]]).froh;

describe("froh", () => {
  it("measures known identical stretches", () => {
    // markers every 10 kb, 0-100 Mb, alternating AA/AG except 20-30 Mb all AA
    const markers = Array.from({ length: 10_001 }, (_, i): Marker => {
      const inStretch = i >= 2000 && i <= 3000;
      return [inStretch || i % 2 === 0 ? AA : AG, i * 10_000];
    });
    expect(figuresOf(markers).froh).toBeCloseTo(0.1, 2);
  });

  it("ignores stretches under 1 Mb", () => {
    // 50 identical markers over 490 kb, again and again
    const markers = Array.from({ length: 1000 }, (_, i): Marker => [
      i % 51 === 50 ? AG : AA,
      i * 10_000,
    ]);
    expect(figuresOf(markers).froh).toBe(0);
  });

  it("needs 25 markers and 1,000,000 bases", () => {
    expect(framed(stretch(25, 2_000_000, 3_000_000))).toBeCloseTo(0.1, 10);
    expect(framed(stretch(24, 2_000_000, 4_000_000))).toBe(0);
    expect(framed(stretch(25, 2_000_000, 2_999_999))).toBe(0);
  });

  it("lets a missing marker neither break a run nor count toward it", () => {
    const gap: Marker = [0, 2_500_001];
    const withGap = (run: Marker[]) => [...run, gap].sort((a, b) => a[1] - b[1]);
    expect(framed(withGap(stretch(25, 2_000_000, 3_000_000)))).toBeCloseTo(0.1, 10);
    expect(framed(withGap(stretch(24, 2_000_000, 3_000_000)))).toBe(0);
    // a missing marker past the last readable one does not lengthen the run
    expect(framed([...stretch(25, 2_000_000, 2_999_999), [0, 3_500_000]])).toBe(0);
  });

  it("ends runs at the end of a chromosome", () => {
    // 2 Mb of 25 markers to the end of each of two chromosomes, after one two-letter marker
    const tail = (chrom: number): Marker[] => [
      [AG, 0, chrom],
      ...stretch(25, 8_000_000, 10_000_000, chrom),
    ];
    expect(figuresOf([...tail(1), ...tail(2)]).froh).toBeCloseTo(0.2, 10);
    // 13 + 13 identical markers do not join across chromosomes
    expect(
      figuresOf([...stretch(13, 0, 2_000_000, 1), ...stretch(13, 2_000_000, 4_000_000, 2)]).froh
    ).toBe(0);
  });

  it("measures against every autosomal marker's position, missing or not", () => {
    const markers: Marker[] = [
      [0, 0],
      ...stretch(25, 2_000_000, 3_000_000),
      [0, 10_000_000],
      ...stretch(25, 0, 5_000_000, 39),
    ];
    expect(figuresOf(markers).froh).toBeCloseTo(0.1, 10);
  });
});

describe("computeFigures", () => {
  it("counts variation over readable autosomal markers only", () => {
    const figures = figuresOf([
      [AA, 1],
      [AG, 2],
      [0, 3],
      [AG, 1, 39],
    ]);
    expect(figures.heterozygosity).toBe(0.5);
    expect(figures.callRate).toBeCloseTo(2 / 3, 10);
  });

  it("reads X variation over readable markers and Y call rate over all Y markers", () => {
    const figures = figuresOf([
      [AA, 1, 39],
      [AG, 2, 39],
      [0, 3, 39],
      [AA, 1, 40],
      [0, 2, 40],
      [0, 3, 40],
      [0, 4, 40],
    ]);
    expect(figures.xHeterozygosity).toBe(0.5);
    expect(figures.yCallRate).toBe(0.25);
  });

  it("gives 0 or null, never NaN, when there is nothing to measure", () => {
    const empty = {
      callRate: 0,
      heterozygosity: 0,
      froh: 0,
      xHeterozygosity: null,
      yCallRate: null,
    };
    expect(figuresOf([])).toEqual(empty);
    expect(figuresOf([[0, 1, 39]])).toEqual(empty);
    expect(figuresOf([[0, 1]])).toEqual(empty);
  });

  it("is method version 1", () => {
    expect(METHOD_VERSION).toBe(1);
  });
});

describe("dnaSex", () => {
  const sexOf = (xHeterozygosity: number | null, yCallRate: number | null) =>
    dnaSex({ xHeterozygosity, yCallRate } as Figures);

  it.each([
    [0.002, 1, "male"],
    [0.09, 0.18, "female"],
    [0.03, 0.7, null],
    [null, 1, null],
    [0.09, null, null],
  ] as const)("X %s, Y %s is %s", (x, y, sex) => {
    expect(sexOf(x, y)).toBe(sex);
  });

  it.each(["male", "female"] as const)("agrees with a synthetic %s", (sex) => {
    const { codes, markers } = syntheticDog({ seed: 3, sex });
    expect(dnaSex(computeFigures(codes, markers.chrom, markers.pos))).toBe(sex);
  });
});
