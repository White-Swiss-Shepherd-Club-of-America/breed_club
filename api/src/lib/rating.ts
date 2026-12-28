import { eq, and, sql } from "drizzle-orm";
import { computeResultScores } from "./scoring.js";
import type { Database } from "../db/client.js";
import {
  dogs,
  dogHealthClearances,
  healthTestTypes,
  healthTestTypeOrgs,
  healthRatingConfigs,
  healthCertVersions,
} from "../db/schema.js";
import type { RatingThresholds, HealthRating, HealthRatingColor, ScoreThresholds } from "../db/schema.js";

// ─── Default Config ──────────────────────────────────────────────────────────

const DEFAULT_CATEGORY_WEIGHTS: Record<string, number> = {
  hips: 20,
  genetics: 20,
  elbows: 15,
  vision: 12,
  spine: 10,
  cardiac: 8,
  patella: 5,
  dentition: 3,
  temperament: 5,
  other: 2,
};

const DEFAULT_CRITICAL_CATEGORIES = new Set(["hips", "genetics", "elbows"]);

const DEFAULT_SCORE_THRESHOLDS: ScoreThresholds = {
  red: 20,
  orange: 40,
  yellow: 60,
  green: 95, // blue requires near-perfect combined scores (e.g., OFA Excellent everywhere)
};

// ─── Types for pure computation ──────────────────────────────────────────────

export interface ClearanceInput {
  health_test_type_id: string;
  organization_id: string;
  result_score: number | null;
  result_score_left: number | null;
  result_score_right: number | null;
  status: string;
}

export interface TestTypeInput {
  id: string;
  is_required: boolean;
  rating_category: string | null;
  category: string;
}

export interface RatingConfig {
  category_weights: Record<string, number>;
  critical_categories: Set<string>;
  score_thresholds: ScoreThresholds;
}

// ─── Pure computation ────────────────────────────────────────────────────────

/**
 * Get the effective score for a clearance.
 * For bilateral tests (L/R), uses the worse (lower) side.
 * For single-value tests, uses result_score.
 */
function getEffectiveScore(c: ClearanceInput): number | null {
  if (c.result_score != null) return c.result_score;
  if (c.result_score_left != null && c.result_score_right != null) {
    return Math.min(c.result_score_left, c.result_score_right);
  }
  if (c.result_score_left != null) return c.result_score_left;
  if (c.result_score_right != null) return c.result_score_right;
  return null;
}

/**
 * Map a 0-100 score through thresholds to a rating level.
 */
function scoreToRatingLevel(
  score: number,
  thresholds: RatingThresholds
): "auto_dq" | "poor" | "fair" | "good" | "excellent" {
  if (score <= thresholds.auto_dq) return "auto_dq";
  if (score <= thresholds.poor) return "poor";
  if (score <= thresholds.fair) return "fair";
  if (score <= thresholds.good) return "good";
  return "excellent";
}

/**
 * Convert an overall weighted score to a color using the club's score thresholds.
 */
function scoreToColor(score: number, thresholds: ScoreThresholds): HealthRatingColor {
  if (score <= thresholds.red) return "red";
  if (score <= thresholds.orange) return "orange";
  if (score <= thresholds.yellow) return "yellow";
  if (score <= thresholds.green) return "green";
  return "blue";
}

/**
 * Get the rating_category for a test type, falling back to category.
 */
function getCategory(tt: TestTypeInput): string {
  return tt.rating_category ?? tt.category;
}

export interface CertVersionInfo {
  id: string;
  name: string;
}

/**
 * Pure computation of health rating from inputs.
 * No database access — fully testable.
 *
 * Null (not rated) when no approved clearance is for one of the test types:
 * nothing is known about the dog, which is not the same as a failing result.
 */
export function computeHealthRating(
  clearances: ClearanceInput[],
  testTypes: TestTypeInput[],
  orgThresholds: Map<string, RatingThresholds | null>, // key: `${testTypeId}:${orgId}`
  config: RatingConfig,
  certVersion?: CertVersionInfo | null
): HealthRating | null {
  const now = new Date().toISOString();

  // Build test type lookup
  const testTypeMap = new Map(testTypes.map((tt) => [tt.id, tt]));

  // Filter to approved clearances for the test types in scope
  const approved = clearances.filter((c) => c.status === "approved" && testTypeMap.has(c.health_test_type_id));
  if (approved.length === 0) return null;

  // Determine which test types have been tested (with approved clearances)
  const testedTestTypeIds = new Set(approved.map((c) => c.health_test_type_id));

  // Check required completeness
  const requiredTypes = testTypes.filter((tt) => tt.is_required);
  const requiredComplete = requiredTypes.every((tt) => testedTestTypeIds.has(tt.id));

  // Per-clearance: compute rating level via thresholds
  let hasAutoDq = false;
  const criticalCategoryIsPoorOrWorse = new Set<string>();

  // Group best scores by category
  // For each category, track the best (highest) effective score
  const categoryBestScores: Record<string, { score: number; count: number }> = {};

  for (const c of approved) {
    const tt = testTypeMap.get(c.health_test_type_id);
    if (!tt) continue;

    const effectiveScore = getEffectiveScore(c);
    if (effectiveScore == null) continue;

    const cat = getCategory(tt);
    const thresholdKey = `${c.health_test_type_id}:${c.organization_id}`;
    const thresholds = orgThresholds.get(thresholdKey);

    // Evaluate rating level if thresholds are configured
    if (thresholds) {
      const level = scoreToRatingLevel(effectiveScore, thresholds);
      if (level === "auto_dq") {
        hasAutoDq = true;
      }
      if ((level === "auto_dq" || level === "poor") && config.critical_categories.has(cat)) {
        criticalCategoryIsPoorOrWorse.add(cat);
      }
    }

    // Track best score per category
    if (!categoryBestScores[cat]) {
      categoryBestScores[cat] = { score: effectiveScore, count: 1 };
    } else {
      categoryBestScores[cat].score = Math.max(categoryBestScores[cat].score, effectiveScore);
      categoryBestScores[cat].count += 1;
    }
  }

  // Categories covered by any approved clearance (regardless of numeric score).
  // Used for saturation and completeness ratio so pass/fail tests aren't invisible.
  const coveredCategories = new Set(
    approved
      .map((c) => testTypeMap.get(c.health_test_type_id))
      .filter((tt): tt is NonNullable<typeof tt> => tt != null)
      .map((tt) => getCategory(tt))
  );

  // Auto-DQ: immediate Red
  if (hasAutoDq) {
    const categoryScores: HealthRating["category_scores"] = {};
    for (const [cat, data] of Object.entries(categoryBestScores)) {
      categoryScores[cat] = {
        color: scoreToColor(data.score, config.score_thresholds),
        score: data.score,
        test_count: data.count,
      };
    }
    const totalCategories = new Set(testTypes.map((tt) => getCategory(tt))).size;
    const testedCategories = coveredCategories.size;

    return {
      color: "red",
      score: 0,
      saturation: totalCategories > 0 ? Math.round((testedCategories / totalCategories) * 100) : 0,
      computed_at: now,
      required_complete: requiredComplete,
      auto_dq: true,
      category_scores: categoryScores,
      cert_version_id: certVersion?.id ?? null,
      cert_version_name: certVersion?.name ?? null,
    };
  }

  // For covered categories that have no numeric score (pass/fail tests, or numeric tests
  // whose result_score couldn't be backfilled), assign a default "good passing" score.
  // Without this, those categories are excluded from rawScore entirely, causing it to
  // stay artificially high (e.g., 100) when every other test happens to score perfectly.
  const DEFAULT_UNSCORED_PASS = 90;
  for (const cat of coveredCategories) {
    if (!(cat in categoryBestScores)) {
      categoryBestScores[cat] = { score: DEFAULT_UNSCORED_PASS, count: 0 };
    }
  }

  // Compute weighted score
  // Only sum weights for categories represented by the test types in scope.
  // When a cert version is active, testTypes is pre-filtered to that version's tests,
  // so this ensures totalWeight matches usedWeight's denominator (no phantom category penalty).
  const representedCategories = new Set(testTypes.map((tt) => getCategory(tt)));
  const totalWeight = [...representedCategories].reduce(
    (sum, cat) => sum + (config.category_weights[cat] ?? config.category_weights["other"] ?? 0),
    0
  );
  let weightedSum = 0;
  let usedWeight = 0;

  for (const [cat, data] of Object.entries(categoryBestScores)) {
    const weight = config.category_weights[cat] ?? config.category_weights["other"] ?? 0;
    weightedSum += data.score * weight;
    usedWeight += weight;
  }

  // rawScore = quality average over only numerically-scored categories
  const rawScore = usedWeight > 0 ? weightedSum / usedWeight : 0;
  // completenessRatio = fraction of cert categories covered by ANY approved clearance.
  // Pass/fail tests (no numeric score) still count as "covered" so they don't tank the score.
  const coveredWeight = [...coveredCategories].reduce(
    (sum, cat) => sum + (config.category_weights[cat] ?? config.category_weights["other"] ?? 0),
    0
  );
  const completenessRatio = totalWeight > 0 ? coveredWeight / totalWeight : 0;
  const overallScore = Math.round(rawScore * completenessRatio);

  // Build category scores
  const categoryScores: HealthRating["category_scores"] = {};
  for (const [cat, data] of Object.entries(categoryBestScores)) {
    categoryScores[cat] = {
      color: scoreToColor(data.score, config.score_thresholds),
      score: data.score,
      test_count: data.count,
    };
  }

  // Compute saturation from covered categories (any approved clearance, not just numeric scores)
  const totalCategories = new Set(testTypes.map((tt) => getCategory(tt))).size;
  const testedCategories = coveredCategories.size;
  const saturation = totalCategories > 0 ? Math.round((testedCategories / totalCategories) * 100) : 0;

  // Determine color from score
  let color = scoreToColor(overallScore, config.score_thresholds);

  // Apply caps
  // Critical category penalty: if any critical category is poor or worse, cap at yellow
  if (criticalCategoryIsPoorOrWorse.size > 0) {
    const capOrder: HealthRatingColor[] = ["red", "orange", "yellow"];
    if (!capOrder.includes(color)) {
      color = "yellow";
    }
  }

  // Required completeness cap: if missing required tests, cap at yellow
  if (!requiredComplete) {
    const capOrder: HealthRatingColor[] = ["red", "orange", "yellow"];
    if (!capOrder.includes(color)) {
      color = "yellow";
    }
  }

  return {
    color,
    score: overallScore,
    saturation,
    computed_at: now,
    required_complete: requiredComplete,
    auto_dq: false,
    category_scores: categoryScores,
    cert_version_id: certVersion?.id ?? null,
    cert_version_name: certVersion?.name ?? null,
  };
}

// ─── Database wrapper ────────────────────────────────────────────────────────

/** What a club's ratings have in common, whichever dog is rated. */
interface ClubRules {
  /** Active cert versions, latest first. */
  certVersions: Array<typeof healthCertVersions.$inferSelect>;
  /** Used where no cert version applies. */
  config: RatingConfig;
  testTypes: TestTypeInput[];
  links: LinkInput[];
}

type DogClearance = RatingInputs["clearances"][number] & { test_date: string };

/**
 * Determine which cert version applies to a dog based on:
 * - Deceased dogs: version active at date_of_death
 * - Living dogs: version active at the dog's most recent approved test_date
 * - No clearances + alive: version active today
 * Returns null if no cert versions exist (fall back to current club config).
 */
function determineCertVersion(
  certVersions: ClubRules["certVersions"],
  dateOfDeath: string | null,
  clearances: DogClearance[]
) {
  const latestTest = clearances
    .filter((c) => c.status === "approved")
    .reduce<string | null>((latest, c) => (latest && latest > c.test_date ? latest : c.test_date), null);
  // Dates are ISO strings, so they compare in date order.
  const evaluationDate = dateOfDeath ?? latestTest ?? new Date().toISOString().split("T")[0];
  return certVersions.find((v) => v.effective_date <= evaluationDate) ?? null;
}

type LinkInput = Pick<
  typeof healthTestTypeOrgs.$inferSelect,
  "health_test_type_id" | "organization_id" | "thresholds" | "result_schema"
>;

/** Everything a dog's rating is computed from. */
export interface RatingInputs {
  clearances: Array<ClearanceInput & { result: string; result_data: Record<string, unknown> | null }>;
  links: LinkInput[];
  testTypes: TestTypeInput[];
  config: RatingConfig;
  certVersion: CertVersionInfo | null;
}

async function loadClubRules(db: Database, clubId: string): Promise<ClubRules> {
  const certVersions = await db.query.healthCertVersions.findMany({
    where: and(eq(healthCertVersions.club_id, clubId), eq(healthCertVersions.is_active, true)),
    orderBy: (v, { desc }) => [desc(v.effective_date)],
  });

  const ratingConfig = await db.query.healthRatingConfigs.findFirst({
    where: eq(healthRatingConfigs.club_id, clubId),
  });

  // Fetch all active test types for this club
  const testTypes = await db
    .select({
      id: healthTestTypes.id,
      is_required: healthTestTypes.is_required,
      rating_category: healthTestTypes.rating_category,
      category: healthTestTypes.category,
    })
    .from(healthTestTypes)
    .where(and(eq(healthTestTypes.club_id, clubId), eq(healthTestTypes.is_active, true)));

  // Fetch thresholds and result_schema for test type + org combos
  const links =
    testTypes.length > 0
      ? await db
          .select({
            health_test_type_id: healthTestTypeOrgs.health_test_type_id,
            organization_id: healthTestTypeOrgs.organization_id,
            thresholds: healthTestTypeOrgs.thresholds,
            result_schema: healthTestTypeOrgs.result_schema,
          })
          .from(healthTestTypeOrgs)
      : [];

  return {
    certVersions,
    config: {
      category_weights: ratingConfig?.category_weights ?? DEFAULT_CATEGORY_WEIGHTS,
      critical_categories: new Set(ratingConfig?.critical_categories ?? DEFAULT_CRITICAL_CATEGORIES),
      score_thresholds: ratingConfig?.score_thresholds ?? DEFAULT_SCORE_THRESHOLDS,
    },
    testTypes,
    links,
  };
}

/** Columns of a clearance that count toward a rating. Preliminary ones never do. */
const clearanceColumns = {
  health_test_type_id: dogHealthClearances.health_test_type_id,
  organization_id: dogHealthClearances.organization_id,
  result_score: dogHealthClearances.result_score,
  result_score_left: dogHealthClearances.result_score_left,
  result_score_right: dogHealthClearances.result_score_right,
  result: dogHealthClearances.result,
  result_data: dogHealthClearances.result_data,
  status: dogHealthClearances.status,
  test_date: dogHealthClearances.test_date,
};

/**
 * What one dog's rating is computed from. No database access.
 * Uses cert version system if versions exist for the club.
 */
function ratingInputs(rules: ClubRules, dateOfDeath: string | null, clearances: DogClearance[]): RatingInputs {
  const certVersion = determineCertVersion(rules.certVersions, dateOfDeath, clearances);
  if (!certVersion) {
    return { clearances, links: rules.links, testTypes: rules.testTypes, config: rules.config, certVersion: null };
  }

  // Only the tests in the version's snapshot count, and all of them are required.
  const required = new Set(certVersion.required_test_type_ids);
  return {
    clearances: clearances.filter((c) => required.has(c.health_test_type_id)),
    links: rules.links,
    testTypes: rules.testTypes.filter((tt) => required.has(tt.id)).map((tt) => ({ ...tt, is_required: true })),
    config: {
      category_weights: certVersion.category_weights,
      critical_categories: new Set(certVersion.critical_categories),
      score_thresholds: certVersion.score_thresholds,
    },
    certVersion: { id: certVersion.id, name: certVersion.version_name },
  };
}

/** Fetch what a dog's rating is computed from. */
export async function loadRatingInputs(db: Database, dogId: string): Promise<RatingInputs | null> {
  const dog = await db.query.dogs.findFirst({
    where: eq(dogs.id, dogId),
    columns: { club_id: true, date_of_death: true },
  });
  if (!dog) return null;

  const clearances = await db
    .select(clearanceColumns)
    .from(dogHealthClearances)
    .where(and(eq(dogHealthClearances.dog_id, dogId), eq(dogHealthClearances.is_preliminary, false)));

  return ratingInputs(await loadClubRules(db, dog.club_id), dog.date_of_death, clearances);
}

/** Compute a rating from loaded inputs, or null if nothing counts toward one. No database access. */
export function rateInputs({ clearances, links, testTypes, config, certVersion }: RatingInputs): HealthRating | null {
  const orgThresholds = new Map<string, RatingThresholds | null>();
  const orgSchemas = new Map<string, unknown>();
  for (const link of links) {
    const key = `${link.health_test_type_id}:${link.organization_id}`;
    orgThresholds.set(key, link.thresholds as RatingThresholds | null);
    orgSchemas.set(key, link.result_schema);
  }

  // Back-fill result_score for clearances where it is null but can be derived from
  // the stored result string + org result_schema (handles clearances created before
  // scoring was implemented, or via import paths that skipped computeResultScores).
  const clearancesWithScores = clearances.map((c) => {
    if (c.result_score != null || c.result_score_left != null || c.result_score_right != null) {
      return c; // already scored
    }
    const schema = orgSchemas.get(`${c.health_test_type_id}:${c.organization_id}`);
    if (!schema || !c.result) return c;
    const computed = computeResultScores(
      c.result,
      c.result_data as Record<string, unknown> | null,
      schema as Parameters<typeof computeResultScores>[2]
    );
    return { ...c, ...computed };
  });

  return computeHealthRating(clearancesWithScores, testTypes, orgThresholds, config, certVersion);
}

/**
 * Fetch all necessary data, compute health rating, and update the dog record.
 * Returns null for a dog left unrated, or that does not exist.
 */
export async function recomputeHealthRating(
  db: Database,
  dogId: string
): Promise<HealthRating | null> {
  const inputs = await loadRatingInputs(db, dogId);
  if (!inputs) return null;
  const rating = rateInputs(inputs);

  // Update dog record
  await db.update(dogs).set({ health_rating: rating }).where(eq(dogs.id, dogId));

  return rating;
}

/**
 * Recompute health ratings for all dogs in a club.
 * Called when cert versions are created/updated/deleted so cached ratings stay current.
 *
 * Runs after the response, where Cloudflare allows 30 seconds, so the number of
 * queries must not grow with the number of dogs.
 */
export async function recomputeAllClubRatings(
  db: Database,
  clubId: string
): Promise<number> {
  const clubDogs = await db
    .select({ id: dogs.id, date_of_death: dogs.date_of_death })
    .from(dogs)
    .where(eq(dogs.club_id, clubId));
  if (clubDogs.length === 0) return 0;

  const clearances = await db
    .select({ dog_id: dogHealthClearances.dog_id, ...clearanceColumns })
    .from(dogHealthClearances)
    .innerJoin(dogs, eq(dogHealthClearances.dog_id, dogs.id))
    .where(and(eq(dogs.club_id, clubId), eq(dogHealthClearances.is_preliminary, false)));
  const byDog = new Map<string, DogClearance[]>();
  for (const { dog_id, ...clearance } of clearances) {
    const others = byDog.get(dog_id);
    if (others) others.push(clearance);
    else byDog.set(dog_id, [clearance]);
  }

  const rules = await loadClubRules(db, clubId);
  const rated = clubDogs.map((dog) => ({
    id: dog.id,
    rating: rateInputs(ratingInputs(rules, dog.date_of_death, byDog.get(dog.id) ?? [])),
  }));

  await db.execute(sql`
    update ${dogs} set health_rating = rated.rating
    from jsonb_to_recordset(${JSON.stringify(rated)}::text::jsonb) as rated(id uuid, rating jsonb)
    where ${dogs.id} = rated.id
  `);

  return clubDogs.length;
}
