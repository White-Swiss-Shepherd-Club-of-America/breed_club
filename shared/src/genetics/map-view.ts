/** What the genetic map page works out from its points, apart from the drawing. */

export interface PlacedPoint {
  x: number;
  y: number;
  z: number;
  kind: "focus" | "mine" | "other";
  /** Both only for a dog the viewer may see. */
  id?: string;
  name?: string;
}

export interface NamedDog {
  id: string;
  name: string;
}

/**
 * The points moved and scaled to fit -1 to 1. One scale for all three axes, so that
 * distances stay true to one another.
 */
export function fitPoints(points: PlacedPoint[]): { x: number; y: number; z: number }[] {
  const span = (axis: "x" | "y" | "z") => {
    const values = points.map((p) => p[axis]);
    const low = Math.min(...values);
    const high = Math.max(...values);
    return { middle: (low + high) / 2, half: (high - low) / 2 };
  };
  const [x, y, z] = [span("x"), span("y"), span("z")];
  const half = Math.max(x.half, y.half, z.half) || 1;
  return points.map((p) => ({
    x: (p.x - x.middle) / half,
    y: (p.y - y.middle) / half,
    z: (p.z - z.middle) / half,
  }));
}

export function countPoints(points: PlacedPoint[]) {
  const counts = { focus: 0, mine: 0, other: 0 };
  for (const point of points) counts[point.kind]++;
  return counts;
}

const dogCount = (n: number) => `${n} ${n === 1 ? "dog" : "dogs"}`;

/** What to call the plain dots: "other" only beside dogs that are marked. */
export const othersLabel = ({ focus, mine }: { focus: number; mine: number }) =>
  focus + mine > 0 ? "Other dogs" : "Dogs";

/** The map in words, for those who cannot see it. Names only the dog being viewed. */
export function mapSummary(points: PlacedPoint[]): string {
  const counts = countPoints(points);
  const { mine, other } = counts;
  const focus = points.find((p) => p.kind === "focus");
  return [
    `Map of ${dogCount(points.length)}.`,
    focus && `Viewing ${focus.name}.`,
    mine > 0 && `${focus ? "Your other dogs" : "Your dogs"}: ${mine}.`,
    other > 0 && `${othersLabel(counts)}: ${other}.`,
  ]
    .filter(Boolean)
    .join(" ");
}

export const collectedSentence = (collected: number, target: number) =>
  `${dogCount(collected)} collected. ${
    collected < target
      ? `A map needs about ${target}.`
      : "The map appears when the club builds it."
  }`;

export const waitingSentence = (waiting: number) =>
  waiting > 0
    ? `${dogCount(waiting)} ${waiting === 1 ? "appears" : "appear"} when the club next updates the map.`
    : null;

export const varianceSentence = (share: readonly number[]) =>
  `3 axes · ${Math.round(100 * share.reduce((a, b) => a + b, 0))}% of the founding dogs' variation`;

/** The dogs the viewer may see by name, in an order that does not change between requests. */
export const namedDogs = (points: PlacedPoint[]): NamedDog[] =>
  points
    .flatMap(({ id, name }) => (id && name ? [{ id, name }] : []))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

export const matchDogs = (dogs: NamedDog[], query: string): NamedDog[] => {
  const wanted = query.trim().toLowerCase();
  return dogs.filter((dog) => dog.name.toLowerCase().includes(wanted));
};

/**
 * The index of the spot at the pointer, or -1. Among those drawn under it, the one of
 * the highest rank is on top and wins. With none under it, the closest within reach.
 */
export function pickNearest(
  spots: { x: number; y: number; size: number; rank: number }[],
  x: number,
  y: number,
  reach: number
): number {
  let best = -1;
  let bestLevel = -2;
  let bestDistance = Infinity;
  spots.forEach((spot, i) => {
    const distance = Math.hypot(spot.x - x, spot.y - y);
    if (distance > Math.max(spot.size, reach)) return;
    const level = distance <= spot.size ? spot.rank : -1;
    if (level > bestLevel || (level === bestLevel && distance < bestDistance)) {
      [best, bestLevel, bestDistance] = [i, level, distance];
    }
  });
  return best;
}
