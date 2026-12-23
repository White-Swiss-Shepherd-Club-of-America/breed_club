/**
 * Decides which scores a test type link keeps when copies of its organization are
 * merged. A choice is made here only where all but one version of the scores are
 * defaults the seed wrote; otherwise it is left to a person.
 */

import { isDeepStrictEqual } from "node:util";
import { defaultScores, findDefaultTest, type LinkScores } from "./default-tests.js";
import type { ResultSchema } from "./schema.js";

/** One link of a duplicated organization, as it is before the merge. */
export interface CopyLink {
  test: {
    id: string;
    name: string;
    short_name: string;
    description: string | null;
    category: string;
    sort_order: number;
  };
  organization: string;
  /** The copy this link belongs to, and the one it is merged into. */
  copyId: string;
  keepId: string;
  /** Date the copy was added. */
  added: string;
  clearances: number;
  scores: LinkScores;
}

export interface ScoresVersion {
  scores: LinkScores;
  /** Whether a release's seed wrote these scores, so that they are not the club's. */
  isDefault: boolean;
  isCurrentDefault: boolean;
  copies: { id: string; added: string; clearances: number }[];
}

export interface DifferingLink {
  testId: string;
  test: string;
  organization: string;
  versions: ScoresVersion[];
  /** Which of `versions` is kept; null while someone has to choose. */
  keep: number | null;
}

export interface KeptLink {
  testId: string;
  keepId: string;
  scores: LinkScores;
}

export interface LinkPlan {
  kept: KeptLink[];
  differing: DifferingLink[];
  /** Links whose kept scores have no thresholds although the default has. */
  withoutThresholds: string[];
}

export const linkName = (test: { name: string; short_name: string }) => `${test.name} (${test.short_name})`;

/**
 * @param choices `<test id>:<copy id>`: for this test, keep the scores this copy has
 * @param defaultThresholds give kept scores without thresholds the default ones
 */
export function planLinks(links: CopyLink[], choices: string[], defaultThresholds: boolean): LinkPlan {
  const byLink = new Map<string, CopyLink[]>();
  for (const link of links) {
    const key = `${link.test.id}:${link.keepId}`;
    byLink.set(key, [...(byLink.get(key) ?? []), link]);
  }

  const unused = new Set(choices);
  const plan: LinkPlan = { kept: [], differing: [], withoutThresholds: [] };

  for (const copies of byLink.values()) {
    const { test, organization, keepId } = copies[0];
    const defaultTest = findDefaultTest(test);
    const defaults = defaultTest ? defaultScores(defaultTest, organization) : [];
    const ageOf = (scores: LinkScores) => defaults.findIndex((d) => isDeepStrictEqual(d, scores));

    const versions: ScoresVersion[] = [];
    for (const { scores, copyId, added, clearances } of copies) {
      const copy = { id: copyId, added, clearances };
      const same = versions.find((v) => isDeepStrictEqual(v.scores, scores));
      if (same) same.copies.push(copy);
      else {
        const age = ageOf(scores);
        versions.push({ scores, isDefault: age !== -1, isCurrentDefault: age === 0, copies: [copy] });
      }
    }

    let keep: number | null = 0;
    if (versions.length > 1) {
      const chosen = versions.filter((v) => v.copies.some((c) => unused.delete(`${test.id}:${c.id}`)));
      if (chosen.length > 1) throw new Error(`More than one choice for ${linkName(test)}, ${organization}`);

      // With more than one version that no release wrote, any could be the club's.
      const clubs = versions.filter((v) => !v.isDefault);
      const newestDefault = () => versions.reduce((a, b) => (ageOf(b.scores) < ageOf(a.scores) ? b : a));
      const version = chosen[0] ?? (clubs.length === 0 ? newestDefault() : clubs.length === 1 ? clubs[0] : null);
      keep = version && versions.indexOf(version);
      plan.differing.push({ testId: test.id, test: linkName(test), organization, versions, keep });
    }
    if (keep === null) continue;

    let { scores } = versions[keep];
    if (!scores.thresholds && defaults[0]?.thresholds) {
      plan.withoutThresholds.push(`${linkName(test)}, ${organization}`);
      if (defaultThresholds) scores = { ...scores, thresholds: defaults[0].thresholds };
    }
    plan.kept.push({ testId: test.id, keepId, scores });
  }

  if (unused.size > 0) {
    throw new Error(`Not a choice between different scores: ${[...unused].join(", ")}`);
  }
  return plan;
}

function describeResults(schema: ResultSchema | null): string {
  if (!schema) return "no results set up";
  const ranges = (list: { max: number; score: number }[]) =>
    list.map((r) => `up to ${r.max} = ${r.score}`).join(", ");
  switch (schema.type) {
    case "enum":
    case "enum_lr": {
      const scores = schema.score_config?.score_map;
      if (!scores) return `${schema.options.join(", ")} (no scores)`;
      const names = [...new Set([...schema.options, ...Object.keys(scores)])];
      return names.map((o) => `${o} ${scores[o] ?? "(no score)"}`).join(", ");
    }
    case "elbow_lr": {
      const scores = schema.score_config?.score_map;
      if (!scores) return "elbow grades (no scores)";
      return Object.entries(scores).map(([grade, score]) => `grade ${grade} ${score}`).join(", ");
    }
    case "numeric_lr":
      return `${schema.fields.map((f) => f.label).join(", ")}: ${
        schema.score_config ? ranges(schema.score_config.ranges) : "no scores"
      }`;
    case "point_score_lr":
      return `total points: ${schema.score_config ? ranges(schema.score_config.ranges) : "no scores"}`;
  }
}

export function describeScores({ result_schema, confidence, thresholds }: LinkScores): string {
  const limits = thresholds
    ? `thresholds: auto DQ ${thresholds.auto_dq}, poor ${thresholds.poor}, fair ${thresholds.fair}, good ${thresholds.good}`
    : "no thresholds";
  return `${describeResults(result_schema)}; confidence ${confidence ?? "not set"}; ${limits}`;
}

/** Differing links as lines of text: those to choose first, then those with a club version. */
export function describeDifferingLinks(links: DifferingLink[]): { title: string; lines: string[] }[] {
  const ofClub = (l: DifferingLink) => l.versions.some((v) => !v.isDefault);
  return [
    {
      title: "CHOOSE which scores to keep. More than one version could be the club's:",
      lines: links.filter((l) => l.keep === null).flatMap(describeLink),
    },
    {
      title: "Links with scores the club changed, or that you chose:",
      lines: links.filter((l) => l.keep !== null && ofClub(l)).flatMap(describeLink),
    },
    {
      title: "Links that only differ in which release's defaults they have:",
      lines: links.filter((l) => l.keep !== null && !ofClub(l)).flatMap(describeLink),
    },
  ];
}

function describeLink(link: DifferingLink): string[] {
  const texts = link.versions.map((v) => describeScores(v.scores));
  const lines = ["", `${link.test}, graded by ${link.organization}`];
  link.versions.forEach(({ scores, isDefault, isCurrentDefault, copies }, i) => {
    const label = isCurrentDefault ? "Default" : isDefault ? "Earlier default" : "Club's version";
    // Differences the words leave out, such as a renamed measurement.
    const alike = texts.filter((t) => t === texts[i]).length > 1;
    const used = copies.filter((c) => c.clearances > 0);
    const total = used.reduce((n, c) => n + c.clearances, 0);
    const perCopy = used.map((c) => `${c.clearances} on ${c.id.slice(0, 8)}`).join(", ");
    lines.push(
      `  ${i === link.keep ? "KEEP " : "     "}${label}: ${texts[i]}`,
      ...(alike ? [`         in full: ${JSON.stringify(scores)}`] : []),
      `         ${copies.length === 1 ? "1 copy" : `${copies.length} copies`} added ${dateRange(copies)}; clearances: ${total}${
        total > 0 ? ` (${perCopy})` : ""
      }`,
      ...(i === link.keep ? [] : [`         to keep it: --scores ${link.testId}:${copies[0].id}`])
    );
  });
  return lines;
}

function dateRange(copies: { added: string }[]): string {
  const dates = copies.map((c) => c.added).sort();
  const [first, last] = [dates[0], dates[dates.length - 1]];
  return first === last ? first : `${first} to ${last}`;
}
