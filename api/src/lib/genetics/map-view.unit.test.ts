import { describe, expect, it } from "vitest";
import {
  collectedSentence,
  countPoints,
  fitPoints,
  mapSummary,
  matchDogs,
  namedDogs,
  pickNearest,
  sharedPairsWording,
  varianceSentence,
  waitingSentence,
  type PlacedPoint,
} from "@breed-club/shared/genetics";

const point = (kind: PlacedPoint["kind"], name?: string, x = 0, y = 0, z = 0): PlacedPoint => ({
  x,
  y,
  z,
  kind,
  ...(name ? { id: `id-${name}`, name } : {}),
});

describe("fitPoints", () => {
  it("centres the points and scales every axis alike", () => {
    expect(fitPoints([point("other", "A", 1, 10, 0), point("other", "B", 5, 12, 0)])).toEqual([
      { x: -1, y: -0.5, z: 0 },
      { x: 1, y: 0.5, z: 0 },
    ]);
  });

  it("copes with no points and with points all in one place", () => {
    expect(fitPoints([])).toEqual([]);
    expect(fitPoints([point("other", "A", 3, 3, 3)])).toEqual([{ x: 0, y: 0, z: 0 }]);
  });
});

describe("countPoints and mapSummary", () => {
  const points = [
    point("focus", "Nova"),
    point("mine", "Sif"),
    point("mine", "Ash"),
    point("other", "Bo"),
    point("other"),
  ];

  it("counts each kind", () => {
    expect(countPoints(points)).toEqual({ focus: 1, mine: 2, other: 2 });
  });

  it("names only the dog being viewed", () => {
    expect(mapSummary(points)).toBe(
      "Map of 5 dogs. Viewing Nova. Your other dogs: 2. Other dogs: 2."
    );
  });

  it("calls the plain dots other dogs only beside marked ones", () => {
    expect(mapSummary([point("other"), point("other")])).toBe("Map of 2 dogs. Dogs: 2.");
  });

  it("says your dogs when none is being viewed", () => {
    expect(mapSummary([point("mine", "Sif")])).toBe("Map of 1 dog. Your dogs: 1.");
  });
});

describe("sentences", () => {
  it("says how many dogs are collected and how many a map needs", () => {
    expect(collectedSentence(12, 30)).toBe("12 dogs collected. A map needs about 30.");
    expect(collectedSentence(1, 30)).toBe("1 dog collected. A map needs about 30.");
  });

  it("no longer asks for more once there are enough", () => {
    const built = "The map appears when the club builds it.";
    expect(collectedSentence(30, 30)).toBe(`30 dogs collected. ${built}`);
    expect(collectedSentence(38, 30)).toBe(`38 dogs collected. ${built}`);
  });

  it("says how many dogs are waiting, if any", () => {
    expect(waitingSentence(0)).toBeNull();
    expect(waitingSentence(1)).toBe("1 dog appears when the club next updates the map.");
    expect(waitingSentence(3)).toBe("3 dogs appear when the club next updates the map.");
  });

  it("gives the three axes' share of the founding dogs' variation", () => {
    expect(varianceSentence([0.06, 0.03, 0.021])).toBe(
      "3 axes · 11% of the founding dogs' variation"
    );
  });

  it("says where a shared percentage stands among pairs of founding dogs", () => {
    const pairs = "pair of the map's founding dogs";
    expect(sharedPairsWording(63.6)).toBe(
      "higher than for 64% of pairs of the map's founding dogs"
    );
    expect(sharedPairsWording(0)).toBe(`as low as or lower than for any ${pairs}`);
    expect(sharedPairsWording(100)).toBe(`as high as or higher than for any ${pairs}`);
    expect(sharedPairsWording(99.8)).toContain("99%");
    expect(sharedPairsWording(0.2)).toContain("1%");
  });
});

describe("namedDogs and matchDogs", () => {
  const dogs = namedDogs([point("other", "Sif"), point("other"), point("mine", "ash")]);

  it("lists only dogs with a name, in name order", () => {
    expect(dogs).toEqual([
      { id: "id-ash", name: "ash" },
      { id: "id-Sif", name: "Sif" },
    ]);
  });

  it("matches part of a name, whatever its case", () => {
    expect(matchDogs(dogs, " SI ")).toEqual([{ id: "id-Sif", name: "Sif" }]);
    expect(matchDogs(dogs, "")).toEqual(dogs);
  });
});

describe("pickNearest", () => {
  const spot = (x: number, rank: number) => ({ x, y: 0, size: 4, rank });

  it("finds the closest spot within reach", () => {
    expect(pickNearest([spot(0, 0), spot(20, 0)], 13, 0, 8)).toBe(1);
    expect(pickNearest([spot(0, 0)], 9, 0, 8)).toBe(-1);
    expect(pickNearest([spot(0, 0)], 19, 0, 20)).toBe(0);
  });

  it("prefers the spot drawn on top", () => {
    expect(pickNearest([spot(0, 2), spot(3, 0)], 3, 0, 8)).toBe(0);
  });

  it("does not let a higher rank farther off win over the spot under the pointer", () => {
    expect(pickNearest([spot(0, 0), spot(15, 2)], 1, 0, 20)).toBe(0);
  });
});
