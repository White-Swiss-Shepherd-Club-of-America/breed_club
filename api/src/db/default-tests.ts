/**
 * The health tests a new club starts with, and the scores of each grading
 * organization. Shared by the seed, which adds them, and the merge of duplicate
 * organizations, which has to tell a club's own scores from these.
 */

import type { RatingThresholds, ResultSchema } from "./schema.js";

/** How one organization's results for one test are scored. */
export type LinkScores = {
  result_schema: ResultSchema | null;
  confidence: number | null;
  thresholds: RatingThresholds | null;
};

export interface DefaultTest {
  name: string;
  short_name: string;
  category: string;
  rating_category: string;
  result_options: string[];
  is_required: boolean;
  description: string;
  sort_order: number;
  grading_orgs: Array<{ name: string } & LinkScores>;
}

// ─── Result Schema Presets (with score_config) ─────────────────────

const OFA_HIPS_SCHEMA: ResultSchema = {
  type: "enum",
  options: ["Excellent", "Good", "Fair", "Borderline", "Mild", "Moderate", "Severe"],
  score_config: {
    score_map: { "Excellent": 100, "Good": 90, "Fair": 70, "Borderline": 50, "Mild": 30, "Moderate": 15, "Severe": 0 },
  },
};

const PENNHIP_SCHEMA: ResultSchema = {
  type: "numeric_lr",
  fields: [{ label: "Distraction Index", key: "di", min: 0, max: 1, step: 0.01 }],
  score_config: {
    field: "di",
    ranges: [
      { max: 0.30, score: 100 },
      { max: 0.40, score: 80 },
      { max: 0.50, score: 60 },
      { max: 0.60, score: 40 },
      { max: 0.70, score: 20 },
      { max: 1.00, score: 0 },
    ],
  },
};

const BVA_HIPS_SCHEMA: ResultSchema = {
  type: "point_score_lr",
  subcategories: [
    { label: "Norberg Angle", key: "norberg_angle", max: 6 },
    { label: "Subluxation", key: "subluxation", max: 6 },
    { label: "Cranial acetabular edge", key: "cranial_acetabular_edge", max: 6 },
    { label: "Dorsal acetabular edge", key: "dorsal_acetabular_edge", max: 6 },
    { label: "Cranial effect acetabular rim", key: "cranial_effect_acetabular_rim", max: 6 },
    { label: "Acetabular fossa", key: "acetabular_fossa", max: 6 },
    { label: "Caudal acetabular edge", key: "caudal_acetabular_edge", max: 5 },
    { label: "Femoral head/neck exostosis", key: "femoral_head_neck_exostosis", max: 6 },
    { label: "Femoral head re-contouring", key: "femoral_head_recontouring", max: 6 },
  ],
  score_config: {
    ranges: [
      { max: 5, score: 100 },
      { max: 10, score: 90 },
      { max: 15, score: 75 },
      { max: 25, score: 50 },
      { max: 35, score: 25 },
      { max: 53, score: 0 },
    ],
  },
};

const SV_HIPS_SCHEMA: ResultSchema = {
  type: "enum",
  options: ["Normal (a1)", "Fast Normal (a2)", "Noch Zugelassen (a3)", "Leicht (a4)", "Mittel (a5)", "Schwer (a6)"],
  score_config: {
    score_map: {
      "Normal (a1)": 100, "Fast Normal (a2)": 85, "Noch Zugelassen (a3)": 60,
      "Leicht (a4)": 35, "Mittel (a5)": 15, "Schwer (a6)": 0,
    },
  },
};

const FCI_HIPS_SCHEMA: ResultSchema = {
  type: "enum",
  options: ["A1", "A2", "B1", "B2", "C1", "C2", "D1", "D2", "E1", "E2"],
  score_config: {
    score_map: { "A1": 100, "A2": 90, "B1": 80, "B2": 70, "C1": 50, "C2": 40, "D1": 20, "D2": 10, "E1": 5, "E2": 0 },
  },
};

const OFA_ELBOWS_SCHEMA: ResultSchema = {
  type: "enum",
  options: ["Normal", "DJD1", "DJD2", "DJD3"],
  score_config: {
    score_map: { "Normal": 100, "DJD1": 66, "DJD2": 33, "DJD3": 0 },
  },
};

const BVA_ELBOWS_SCHEMA: ResultSchema = {
  type: "elbow_lr",
  score_config: {
    score_map: { "0": 100, "1": 66, "2": 33, "3": 0 },
  },
};

// ─── Shared enum schemas for simple pass/fail and genetic tests ───

const NORMAL_ABNORMAL_SCHEMA: ResultSchema = {
  type: "enum",
  options: ["Normal", "Abnormal"],
  score_config: {
    score_map: { "Normal": 100, "Abnormal": 0 },
  },
};

const EYE_SCHEMA: ResultSchema = {
  type: "enum",
  options: ["Normal", "Normal w/Breeder Option", "Abnormal"],
  score_config: {
    score_map: { "Normal": 100, "Normal w/Breeder Option": 75, "Abnormal": 0 },
  },
};

const GENETIC_CLEAR_CARRIER_AFFECTED: ResultSchema = {
  type: "enum",
  options: ["Clear", "Carrier", "Affected"],
  score_config: {
    score_map: { "Clear": 100, "Carrier": 50, "Affected": 0 },
  },
};

const DM_SCHEMA: ResultSchema = {
  type: "enum",
  options: ["Normal/Clear", "Carrier", "At Risk/Affected"],
  score_config: {
    score_map: { "Normal/Clear": 100, "Carrier": 50, "At Risk/Affected": 0 },
  },
};

const MDR1_SCHEMA: ResultSchema = {
  type: "enum",
  options: ["Normal/Normal", "Normal/Mutant", "Mutant/Mutant"],
  score_config: {
    score_map: { "Normal/Normal": 100, "Normal/Mutant": 50, "Mutant/Mutant": 0 },
  },
};

const DENTITION_SCHEMA: ResultSchema = {
  type: "enum",
  options: ["Full", "Missing Teeth"],
  score_config: {
    score_map: { "Full": 100, "Missing Teeth": 30 },
  },
};

// ─── Test Type Definitions ────────────────────────────────────────

export const DEFAULT_TESTS: DefaultTest[] = [
  {
    name: "Hip Dysplasia",
    short_name: "Hips",
    category: "orthopedic",
    rating_category: "hips",
    result_options: ["Excellent", "Good", "Fair", "Borderline", "Mild", "Moderate", "Severe"],
    is_required: true,
    description: "Hip joint evaluation. OFA uses radiographic grading; PennHIP uses distraction index measurement; BVA/KC uses point scoring.",
    sort_order: 1,
    grading_orgs: [
      { name: "OFA", result_schema: OFA_HIPS_SCHEMA, confidence: 4, thresholds: { auto_dq: 15, poor: 30, fair: 50, good: 70 } },
      { name: "PennHIP", result_schema: PENNHIP_SCHEMA, confidence: 9, thresholds: { auto_dq: 20, poor: 40, fair: 60, good: 80 } },
      { name: "BVA/KC", result_schema: BVA_HIPS_SCHEMA, confidence: 8, thresholds: { auto_dq: 0, poor: 25, fair: 50, good: 75 } },
      { name: "SV", result_schema: SV_HIPS_SCHEMA, confidence: 7, thresholds: { auto_dq: 15, poor: 35, fair: 60, good: 85 } },
      { name: "FCI", result_schema: FCI_HIPS_SCHEMA, confidence: 7, thresholds: { auto_dq: 10, poor: 40, fair: 70, good: 90 } },
    ],
  },
  {
    name: "Elbow Dysplasia",
    short_name: "Elbows",
    category: "orthopedic",
    rating_category: "elbows",
    result_options: ["Normal", "DJD1", "DJD2", "DJD3"],
    is_required: true,
    description: "Elbow joint evaluation for degenerative joint disease.",
    sort_order: 2,
    grading_orgs: [
      { name: "OFA", result_schema: OFA_ELBOWS_SCHEMA, confidence: 4, thresholds: { auto_dq: 0, poor: 33, fair: 66, good: 90 } },
      { name: "BVA/KC", result_schema: BVA_ELBOWS_SCHEMA, confidence: 8, thresholds: { auto_dq: 0, poor: 33, fair: 66, good: 90 } },
    ],
  },
  {
    name: "Patellar Luxation",
    short_name: "Patellas",
    category: "orthopedic",
    rating_category: "patella",
    result_options: ["Normal", "Abnormal"],
    is_required: false,
    description: "Kneecap evaluation for luxation tendency.",
    sort_order: 3,
    grading_orgs: [{ name: "OFA", result_schema: NORMAL_ABNORMAL_SCHEMA, confidence: 7, thresholds: { auto_dq: 0, poor: 0, fair: 50, good: 90 } }],
  },
  {
    name: "Cardiac",
    short_name: "Cardiac",
    category: "cardiac",
    rating_category: "cardiac",
    result_options: ["Normal", "Abnormal"],
    is_required: true,
    description: "Basic cardiac examination or echocardiogram by veterinary cardiologist.",
    sort_order: 4,
    grading_orgs: [{ name: "OFA", result_schema: NORMAL_ABNORMAL_SCHEMA, confidence: 8, thresholds: { auto_dq: 0, poor: 0, fair: 50, good: 90 } }],
  },
  {
    name: "Eye Examination",
    short_name: "Eyes",
    category: "vision",
    rating_category: "vision",
    result_options: ["Normal", "Normal w/Breeder Option", "Abnormal"],
    is_required: true,
    description: "Companion Animal Eye Registry (CAER) exam by veterinary ophthalmologist.",
    sort_order: 5,
    grading_orgs: [
      { name: "CAER", result_schema: EYE_SCHEMA, confidence: 8, thresholds: { auto_dq: 0, poor: 0, fair: 50, good: 90 } },
      { name: "OFA", result_schema: EYE_SCHEMA, confidence: 8, thresholds: { auto_dq: 0, poor: 0, fair: 50, good: 90 } },
    ],
  },
  {
    name: "Thyroid",
    short_name: "Thyroid",
    category: "thyroid",
    rating_category: "other",
    result_options: ["Normal", "Abnormal"],
    is_required: false,
    description: "Thyroid function blood test (T4, free T4, TSH, TgAA).",
    sort_order: 6,
    grading_orgs: [{ name: "OFA", result_schema: NORMAL_ABNORMAL_SCHEMA, confidence: 8, thresholds: { auto_dq: 0, poor: 0, fair: 50, good: 90 } }],
  },
  {
    name: "Degenerative Myelopathy (DM)",
    short_name: "DM",
    category: "genetic",
    rating_category: "genetics",
    result_options: ["Normal/Clear", "Carrier", "At Risk/Affected"],
    is_required: true,
    description: "DNA test for SOD1 mutation. Progressive spinal cord disease, typical onset 8-14 years. Note: test reliability is limited.",
    sort_order: 7,
    grading_orgs: [
      { name: "OFA", result_schema: DM_SCHEMA, confidence: 10, thresholds: { auto_dq: 0, poor: 0, fair: 25, good: 75 } },
      { name: "Embark", result_schema: DM_SCHEMA, confidence: 10, thresholds: { auto_dq: 0, poor: 0, fair: 25, good: 75 } },
      { name: "Animal Genetics", result_schema: DM_SCHEMA, confidence: 10, thresholds: { auto_dq: 0, poor: 0, fair: 25, good: 75 } },
      { name: "UC Davis VGL", result_schema: DM_SCHEMA, confidence: 10, thresholds: { auto_dq: 0, poor: 0, fair: 25, good: 75 } },
      { name: "Wisdom Panel", result_schema: DM_SCHEMA, confidence: 10, thresholds: { auto_dq: 0, poor: 0, fair: 25, good: 75 } },
    ],
  },
  {
    name: "Multi-Drug Resistance 1 (MDR1)",
    short_name: "MDR1",
    category: "genetic",
    rating_category: "genetics",
    result_options: ["Normal/Normal", "Normal/Mutant", "Mutant/Mutant"],
    is_required: true,
    description: "DNA test for ABCB1 (MDR1) gene mutation. Affects ability to process certain drugs including ivermectin, loperamide, acepromazine.",
    sort_order: 8,
    grading_orgs: [
      { name: "OFA", result_schema: MDR1_SCHEMA, confidence: 10, thresholds: { auto_dq: 0, poor: 0, fair: 25, good: 75 } },
      { name: "Embark", result_schema: MDR1_SCHEMA, confidence: 10, thresholds: { auto_dq: 0, poor: 0, fair: 25, good: 75 } },
      { name: "Animal Genetics", result_schema: MDR1_SCHEMA, confidence: 10, thresholds: { auto_dq: 0, poor: 0, fair: 25, good: 75 } },
      { name: "UC Davis VGL", result_schema: MDR1_SCHEMA, confidence: 10, thresholds: { auto_dq: 0, poor: 0, fair: 25, good: 75 } },
      { name: "Wisdom Panel", result_schema: MDR1_SCHEMA, confidence: 10, thresholds: { auto_dq: 0, poor: 0, fair: 25, good: 75 } },
    ],
  },
  {
    name: "Von Willebrand's Disease (vWD)",
    short_name: "vWD",
    category: "genetic",
    rating_category: "genetics",
    result_options: ["Clear", "Carrier", "Affected"],
    is_required: false,
    description: "DNA test for inherited bleeding disorder. Encouraged due to GSD ancestry.",
    sort_order: 9,
    grading_orgs: [
      { name: "OFA", result_schema: GENETIC_CLEAR_CARRIER_AFFECTED, confidence: 10, thresholds: { auto_dq: 0, poor: 0, fair: 25, good: 75 } },
      { name: "Embark", result_schema: GENETIC_CLEAR_CARRIER_AFFECTED, confidence: 10, thresholds: { auto_dq: 0, poor: 0, fair: 25, good: 75 } },
      { name: "Animal Genetics", result_schema: GENETIC_CLEAR_CARRIER_AFFECTED, confidence: 10, thresholds: { auto_dq: 0, poor: 0, fair: 25, good: 75 } },
      { name: "UC Davis VGL", result_schema: GENETIC_CLEAR_CARRIER_AFFECTED, confidence: 10, thresholds: { auto_dq: 0, poor: 0, fair: 25, good: 75 } },
    ],
  },
  {
    name: "Hemophilia A",
    short_name: "Hemo A",
    category: "genetic",
    rating_category: "genetics",
    result_options: ["Clear", "Carrier", "Affected"],
    is_required: false,
    description: "DNA test for Factor VIII deficiency. Sex-linked bleeding disorder recommended due to GSD ancestry.",
    sort_order: 10,
    grading_orgs: [
      { name: "OFA", result_schema: GENETIC_CLEAR_CARRIER_AFFECTED, confidence: 10, thresholds: { auto_dq: 0, poor: 0, fair: 25, good: 75 } },
      { name: "Embark", result_schema: GENETIC_CLEAR_CARRIER_AFFECTED, confidence: 10, thresholds: { auto_dq: 0, poor: 0, fair: 25, good: 75 } },
      { name: "Animal Genetics", result_schema: GENETIC_CLEAR_CARRIER_AFFECTED, confidence: 10, thresholds: { auto_dq: 0, poor: 0, fair: 25, good: 75 } },
      { name: "UC Davis VGL", result_schema: GENETIC_CLEAR_CARRIER_AFFECTED, confidence: 10, thresholds: { auto_dq: 0, poor: 0, fair: 25, good: 75 } },
    ],
  },
  {
    name: "Leukocyte Adhesion Deficiency (LAD)",
    short_name: "LAD",
    category: "genetic",
    rating_category: "genetics",
    result_options: ["Clear", "Carrier", "Affected"],
    is_required: false,
    description: "DNA test for immune system deficiency.",
    sort_order: 11,
    grading_orgs: [
      { name: "OFA", result_schema: GENETIC_CLEAR_CARRIER_AFFECTED, confidence: 10, thresholds: { auto_dq: 0, poor: 0, fair: 25, good: 75 } },
      { name: "Embark", result_schema: GENETIC_CLEAR_CARRIER_AFFECTED, confidence: 10, thresholds: { auto_dq: 0, poor: 0, fair: 25, good: 75 } },
      { name: "Animal Genetics", result_schema: GENETIC_CLEAR_CARRIER_AFFECTED, confidence: 10, thresholds: { auto_dq: 0, poor: 0, fair: 25, good: 75 } },
    ],
  },
  {
    name: "Dentition",
    short_name: "Dentition",
    category: "dental",
    rating_category: "dentition",
    result_options: ["Full", "Missing Teeth"],
    is_required: false,
    description: "Veterinary examination of teeth for completeness.",
    sort_order: 12,
    grading_orgs: [{ name: "OFA", result_schema: DENTITION_SCHEMA, confidence: 7, thresholds: { auto_dq: 0, poor: 0, fair: 15, good: 80 } }],
  },
];

/** Descriptions that differed in earlier releases. */
const EARLIER_DESCRIPTIONS: Record<string, string> = {
  Hips: "Hip joint evaluation. OFA uses radiographic grading; PennHIP uses distraction index measurement.",
};

/**
 * The default test that a club's test started as, also if the club renamed it.
 * Its place in the list is the last resort, for one whose texts all changed.
 */
export function findDefaultTest(test: {
  name: string;
  short_name: string;
  description: string | null;
  category: string;
  sort_order: number;
}): DefaultTest | undefined {
  return (
    DEFAULT_TESTS.find((d) => d.short_name === test.short_name) ??
    DEFAULT_TESTS.find((d) => d.name === test.name) ??
    DEFAULT_TESTS.find((d) =>
      [d.description, EARLIER_DESCRIPTIONS[d.short_name]].includes(test.description ?? "")
    ) ??
    DEFAULT_TESTS.find((d) => d.category === test.category && d.sort_order === test.sort_order)
  );
}

/**
 * Every version of a link's default scores that a release has written, newest
 * first: since March 2026 with thresholds, before that without them, before that
 * only the result options of hips and elbows, and at first nothing.
 */
export function defaultScores(test: DefaultTest, organization: string): LinkScores[] {
  const org = test.grading_orgs.find((o) => o.name === organization);
  if (!org) return [];
  const { result_schema, confidence, thresholds } = org;
  const versions: LinkScores[] = [
    { result_schema, confidence, thresholds },
    { result_schema, confidence, thresholds: null },
  ];
  if (result_schema && ["Hips", "Elbows"].includes(test.short_name)) {
    const { score_config: _, ...optionsOnly } = result_schema;
    versions.push({ result_schema: optionsOnly, confidence: null, thresholds: null });
  }
  versions.push({ result_schema: null, confidence: null, thresholds: null });
  return versions;
}
