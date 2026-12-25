/**
 * The mathematics of the diversity map: three fixed axes fitted to a founding group, on which any
 * later dog can be placed without moving anyone.
 *
 * Each dog is its count (0, 1 or 2) of one letter at each marker, less the founders' mean count;
 * a missing genotype is the mean, so 0. With X the dogs-by-markers table of those values, and m
 * the number of markers, the axes come from the dogs-by-dogs matrix G = X X' / m. For G's three
 * largest eigenvalues l with eigenvectors u, the founders' scores are sqrt(l) u and the markers'
 * weights X' u / (m sqrt(l)), so that a dog's score is the sum of its values times the weights.
 *
 * All three axes are on one scale, so distances mean something. Dividing by m keeps that scale
 * from growing with the number of markers, so a rebuilt map is about the same size. The origin is
 * the founders' average.
 *
 * Script-only: nothing outside api/src/scripts may import this, to keep ml-matrix out of the Worker.
 */
import { EigenvalueDecomposition, Matrix, SingularValueDecomposition } from "ml-matrix";
import { encodePair, PAIRS } from "@breed-club/shared/genetics";

type Triple = [number, number, number];
/** Nine numbers, row by row. A row vector times it gives the result. */
export type Matrix3 = number[];

export interface Axes {
  /** Per marker, the homozygous code (1 to 4) of the counted letter. */
  counted: number[];
  /** Per marker, the homozygous code of the founders' other letter, or 0 if they have only one. */
  other: number[];
  means: Float32Array;
  weights: [Float32Array, Float32Array, Float32Array];
  /** One position per founder, in the order given. */
  scores: number[][];
  /** Each axis's share of the total variance among founders. */
  varianceShare: Triple;
}

const AUTOSOMES = 38;
/** Enough to orient a flat axis in `alignAxes`, too little to steer anything else. */
const NUDGE = 1e-9;
const MAX_MISSING = 0.05;
const MIN_RARER = 0.05;
const MIN_SPACING = 50_000;
const MIN_DOGS = 4;
/** Codes 1 to 4 are two of the same letter: A, C, G, T. */
const LETTERS = "ACGT";
/** An eigenvalue this small a share of the total is rounding error: the axis is flat. */
const FLAT = 1e-10;

/** How often each letter code (1 to 4) occurs at a marker, and how many dogs lack a genotype. */
function tally(dogs: Uint8Array[], marker: number) {
  const letters = [0, 0, 0, 0, 0];
  let missing = 0;
  let unknown = 0;
  for (const codes of dogs) {
    const code = codes[marker];
    if (code === 0) {
      missing++;
      continue;
    }
    for (const letter of PAIRS[code - 1]) {
      const index = LETTERS.indexOf(letter) + 1;
      if (index) letters[index]++;
      else unknown++;
    }
  }
  const seen = [1, 2, 3, 4].filter((l) => letters[l] > 0);
  return { letters, seen, missing, unknown };
}

/**
 * The markers a map is built from: autosomal, exactly two of A, C, G and T seen, missing in at most
 * 5% of dogs, rarer letter at least 5%, and at least 50,000 bases apart. In chromosome and position
 * order.
 */
export function selectMarkers(dogs: Uint8Array[], chrom: Uint8Array, pos: Uint32Array): number[] {
  const eligible: number[] = [];
  for (let i = 0; i < chrom.length; i++) {
    if (chrom[i] < 1 || chrom[i] > AUTOSOMES) continue;
    const { letters, seen, missing, unknown } = tally(dogs, i);
    if (unknown || seen.length !== 2 || missing > MAX_MISSING * dogs.length) continue;
    const [a, b] = seen.map((l) => letters[l]);
    if (Math.min(a, b) >= MIN_RARER * (a + b)) eligible.push(i);
  }
  eligible.sort((a, b) => chrom[a] - chrom[b] || pos[a] - pos[b] || a - b);
  let last = -1;
  return eligible.filter((i) => {
    if (last >= 0 && chrom[i] === chrom[last] && pos[i] - pos[last] < MIN_SPACING) return false;
    last = i;
    return true;
  });
}

/**
 * Each dog's count of the counted letter less the mean, at each marker. A missing genotype, or one
 * with a letter the founders did not have, is 0 and listed in `missing`.
 */
function values(
  dogs: Uint8Array[],
  markers: number[],
  { counted, other, means }: Pick<Axes, "counted" | "other" | "means">
) {
  // For each marker, the count (0 to 2) for each of the genotype codes, or -1.
  const counts = new Int8Array(markers.length * 16).fill(-1);
  markers.forEach((_, j) => {
    const a = LETTERS[counted[j] - 1];
    const b = LETTERS[other[j] - 1];
    if (a) counts[j * 16 + counted[j]] = 2;
    if (b) {
      counts[j * 16 + other[j]] = 0;
      counts[j * 16 + encodePair(a, b)] = 1;
    }
  });
  const missing: number[][] = [];
  const x = dogs.map((codes) => {
    const row = new Float64Array(markers.length);
    const gaps: number[] = [];
    for (let j = 0; j < markers.length; j++) {
      const count = counts[j * 16 + codes[markers[j]]];
      if (count < 0) gaps.push(j);
      else row[j] = count - means[j];
    }
    missing.push(gaps);
    return row;
  });
  return { x, missing };
}

function dot(a: Float64Array, b: ArrayLike<number>): number {
  let sum = 0;
  for (let j = 0; j < a.length; j++) sum += a[j] * b[j];
  return sum;
}

/** The three largest eigenvalues of a dogs-by-dogs matrix, their eigenvectors and the scores. */
function topThree(gram: number[][]) {
  const total = gram.reduce((sum, row, i) => sum + row[i], 0);
  const eig = new EigenvalueDecomposition(new Matrix(gram), { assumeSymmetric: true });
  const found = eig.realEigenvalues;
  const vectors = eig.eigenvectorMatrix;
  const order = found.map((_, i) => i).sort((a, b) => found[b] - found[a]);
  const lambda = [0, 1, 2].map((k) => (found[order[k]] > FLAT * total ? found[order[k]] : 0));
  const u = [0, 1, 2].map((k) => gram.map((_, i) => (lambda[k] ? vectors.get(i, order[k]) : 0)));
  const scores = gram.map((_, i) => [0, 1, 2].map((k) => Math.sqrt(lambda[k]) * u[k][i]));
  return { total, lambda, u, scores };
}

function requireEnough(dogs: Uint8Array[]) {
  if (dogs.length < MIN_DOGS) throw new Error(`A map needs at least ${MIN_DOGS} dogs`);
}

export function fitAxes(dogs: Uint8Array[], markers: number[]): Axes {
  requireEnough(dogs);
  const m = markers.length;
  const counted: number[] = [];
  const other: number[] = [];
  const means = new Float32Array(m);
  markers.forEach((marker, j) => {
    const { letters, seen } = tally(dogs, marker);
    const [first = 0, second = 0] = seen;
    counted.push(first);
    other.push(second);
    const known = letters[first] + letters[second];
    if (known) means[j] = (2 * letters[first]) / known;
  });

  const { x } = values(dogs, markers, { counted, other, means });
  const gram = x.map(() => new Array<number>(x.length));
  for (let i = 0; i < x.length; i++) {
    for (let l = i; l < x.length; l++) gram[i][l] = gram[l][i] = dot(x[i], x[l]) / m;
  }
  // Markers with one letter, or none, say nothing about who differs from whom.
  if (!other.some(Boolean) || !gram.some((row, i) => row[i] > 0)) {
    throw new Error("No usable markers: the dogs do not differ at any of them");
  }
  const { total, lambda, u, scores } = topThree(gram);

  const weights: Axes["weights"] = [new Float32Array(m), new Float32Array(m), new Float32Array(m)];
  weights.forEach((axis, k) => {
    if (!lambda[k]) return;
    const sum = new Float64Array(m);
    x.forEach((row, i) => {
      for (let j = 0; j < m; j++) sum[j] += u[k][i] * row[j];
    });
    // An eigenvector's sign is arbitrary: make the largest weight positive.
    let largest = 0;
    for (let j = 1; j < m; j++) if (Math.abs(sum[j]) > Math.abs(sum[largest])) largest = j;
    const sign = sum[largest] < 0 ? -1 : 1;
    for (let j = 0; j < m; j++) axis[j] = (sign * sum[j]) / (m * Math.sqrt(lambda[k]));
    if (sign < 0) for (const score of scores) score[k] = -score[k];
  });

  return {
    counted,
    other,
    means,
    weights,
    scores,
    varianceShare: lambda.map((l) => l / total) as Triple,
  };
}

/** A dog's position. `markers` are the ones the axes were fitted to, as indexes into `codes`. */
export function project(codes: Uint8Array, markers: number[], axes: Axes): Triple {
  const [row] = values([codes], markers, axes).x;
  return axes.weights.map((weights) => dot(row, weights)) as Triple;
}

function columnMeans(points: number[][]): number[] {
  return [0, 1, 2].map((k) => points.reduce((sum, p) => sum + p[k], 0) / points.length);
}

/**
 * The rotation or reflection (no scaling) that, with both sets centred, takes `from` closest to
 * `to`: orthogonal Procrustes. Apply as a row vector times this matrix.
 */
function rotation(from: number[][], to: number[][]): number[][] {
  const a = columnMeans(from);
  const b = columnMeans(to);
  const cross = [0, 1, 2].map((r) =>
    [0, 1, 2].map((c) => from.reduce((sum, p, i) => sum + (p[r] - a[r]) * (to[i][c] - b[c]), 0))
  );
  const svd = new SingularValueDecomposition(new Matrix(cross));
  return svd.leftSingularVectors.mmul(svd.rightSingularVectors.transpose()).to2DArray();
}

const turn = (point: number[], r: number[][]): Triple =>
  [0, 1, 2].map((c) => point[0] * r[0][c] + point[1] * r[1][c] + point[2] * r[2][c]) as Triple;

export function diagonal([a, b, c]: Triple): Matrix3 {
  return [a, 0, 0, 0, b, 0, 0, 0, c];
}

/**
 * Turns a map to lie as close as possible to `target`, positions of the same founders in the same
 * order: the best rotation or reflection R of the founders as the map shows them (score times
 * `founderScale`), so that an axis of noise does not steer the turn. Where those say nothing, as
 * about which way round a flat axis goes, the unscaled scores decide. Only rotates or reflects:
 * the result stays centred on its own founders, because `project` and the founder correction are
 * both measured from that origin.
 *
 * Scores and weights turn by R. The founder correction becomes R' diag(founderScale) R, which takes
 * a founder's turned score to its shown position, turned. One number per axis would be wrong once a
 * strong axis and a weak one are mixed.
 *
 * A rotated axis mixes the old ones, so `varianceShare` becomes the share of the founders' variance
 * lying along each new axis. The three still add up to the same, but need not be in order.
 */
export function alignAxes(
  axes: Axes,
  founderScale: Triple,
  target: number[][]
): { axes: Axes; founderMatrix: Matrix3 } {
  if (target.length !== axes.scores.length) {
    throw new Error("alignAxes needs one target position per founder");
  }
  const from = axes.scores.map((p) => p.map((v, k) => v * (founderScale[k] + NUDGE)));
  const r = rotation(from, target);
  const scores = axes.scores.map((p) => turn(p, r));
  const weights = [0, 1, 2].map((c) =>
    axes.weights[0].map(
      (_, j) =>
        axes.weights[0][j] * r[0][c] +
        axes.weights[1][j] * r[1][c] +
        axes.weights[2][j] * r[2][c]
    )
  ) as Axes["weights"];
  // Turning keeps the founders' variance, so the total follows from the three axes together.
  const squares = (points: number[][]) =>
    [0, 1, 2].map((k) => points.reduce((sum, p) => sum + p[k] ** 2, 0));
  const sum = (numbers: number[]) => numbers.reduce((a, b) => a + b, 0);
  const total = sum(squares(axes.scores)) / sum(axes.varianceShare);
  const varianceShare = squares(scores).map((s) => s / total) as Triple;
  const founderMatrix = [0, 1, 2].flatMap((i) =>
    [0, 1, 2].map((j) => founderScale.reduce((sum, s, k) => sum + r[k][i] * s * r[k][j], 0))
  );
  return { axes: { ...axes, weights, scores, varianceShare }, founderMatrix };
}

function median(numbers: number[]): number {
  const sorted = [...numbers].sort((a, b) => a - b);
  return (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2;
}

/**
 * Founders sit further out on the map than a dog that had no part in fitting it, because the axes
 * follow their own quirks. This measures by how much: each founder in turn is left out, the axes
 * are refitted without it and lined up with the full map, and it is placed like a new dog.
 *
 * `founderScale` is, per axis, how much of a founder's position survives that: the slope of
 * left-out position on full score, kept within 0 to 1. The map shows founders at their score times
 * this (times `alignAxes`'s `founderMatrix` once turned), and every other dog where `project` puts
 * it. An axis with no real structure comes out near
 * 0, so the founders go flat on it. `medianError` is the typical distance from a founder's scaled
 * score to its left-out position, relative to the typical left-out distance from the center; it
 * throws if that typical distance is 0, as then there is nothing to measure against.
 *
 * `axes` must be as `fitAxes` gave them for these dogs and markers, before any alignment: one number
 * per axis only holds on the fit's own axes. A refit's dogs-by-dogs matrix is worked
 * out from the full one, by correcting for how the means move, not from the genotypes again.
 */
export function leaveOneOut(
  dogs: Uint8Array[],
  markers: number[],
  axes: Axes
): { founderScale: Triple; medianError: number } {
  requireEnough(dogs);
  const n = dogs.length;
  const m = markers.length;
  const { x, missing } = values(dogs, markers, axes);
  const present = missing.map((gaps) => {
    const flags = new Uint8Array(m).fill(1);
    for (const j of gaps) flags[j] = 0;
    return flags;
  });
  const observed = new Array<number>(m).fill(n);
  for (const gaps of missing) for (const j of gaps) observed[j]--;
  const full = x.map((row) => x.map((other) => dot(row, other)));

  const placed = dogs.map((_, out) => {
    // How far each marker's mean moves without this dog.
    const shift = new Float64Array(m);
    for (let j = 0; j < m; j++) {
      if (present[out][j] && observed[j] > 1) shift[j] = -x[out][j] / (observed[j] - 1);
    }
    const rest = x.map((_, i) => i).filter((i) => i !== out);

    // Sum over markers of (x_i - shift)(x_l - shift), counting only markers each dog has.
    const along = rest.map((i) => dot(x[i], shift));
    const squared = dot(shift, shift);
    const gapSquared = rest.map((i) => missing[i].reduce((sum, j) => sum + shift[j] ** 2, 0));
    const gram = rest.map(() => new Array<number>(rest.length));
    /** Dog i's part of `along[i]` at the markers dog l lacks. */
    const lacking = (i: number, l: number) =>
      missing[l].reduce((sum, j) => sum + x[i][j] * shift[j], 0);
    rest.forEach((i, a) => {
      for (let b = a; b < rest.length; b++) {
        const l = rest[b];
        const both = missing[l].reduce((sum, j) => sum + (present[i][j] ? 0 : shift[j] ** 2), 0);
        gram[a][b] = gram[b][a] =
          (full[i][l] -
            (along[a] - lacking(i, l)) -
            (along[b] - lacking(l, i)) +
            (squared - gapSquared[a] - gapSquared[b] + both)) /
          m;
      }
    });
    const { lambda, u, scores } = topThree(gram);

    const left = x[out].map((value, j) => (present[out][j] ? value - shift[j] : 0));
    const products = rest.map((i) => {
      let sum = 0;
      for (let j = 0; j < m; j++) if (present[i][j]) sum += left[j] * (x[i][j] - shift[j]);
      return sum / m;
    });
    const projected = [0, 1, 2].map((k) =>
      lambda[k] ? dot(Float64Array.from(u[k]), products) / Math.sqrt(lambda[k]) : 0
    );

    // The refit is centred on the remaining founders, wherever they sit on the full map.
    const target = rest.map((i) => axes.scores[i]);
    const origin = columnMeans(target);
    return turn(projected, rotation(scores, target)).map((v, k) => v + origin[k]);
  });

  // Least squares through the origin, which is how the scale is applied. Regressing this way
  // round divides by the founders' own spread, which is never close to 0 on an axis that exists.
  const founderScale = [0, 1, 2].map((k) => {
    const squares = axes.scores.reduce((sum, s) => sum + s[k] ** 2, 0);
    if (!squares) return 0;
    const slope = placed.reduce((sum, p, i) => sum + p[k] * axes.scores[i][k], 0) / squares;
    return Math.min(1, Math.max(0, slope));
  }) as Triple;
  const errors = placed.map((p, i) =>
    Math.hypot(...p.map((v, k) => axes.scores[i][k] * founderScale[k] - v))
  );
  const spread = median(placed.map((p) => Math.hypot(...p)));
  if (!spread) throw new Error("Left-out dogs all land at the center: the founders barely differ");
  return { founderScale, medianError: median(errors) / spread };
}
