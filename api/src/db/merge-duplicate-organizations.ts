/**
 * Merges organizations that exist more than once under the same club and name.
 * The seed script used to add a new copy of each on every run.
 *
 * One copy is kept, everything that refers to the others is moved to it, and the
 * others are removed, all in one transaction. Without --apply it only reports.
 *
 * Copies of a test type link can have different scores. The club's own are kept
 * over the seed's defaults, and where that does not settle it, --apply refuses
 * until each is chosen with --scores.
 *
 * Back up the database (or make a database branch) before using --apply.
 *
 * Usage: DATABASE_URL=... npx tsx src/db/merge-duplicate-organizations.ts [options]
 *
 *   --apply                         Make the changes.
 *   --keep <id>                     Which copy to keep, where copies have different details.
 *   --scores <test id>:<copy id>    Which copy's scores to keep for a test.
 *   --default-thresholds            Give kept scores that have no thresholds the default ones.
 */

import { isDeepStrictEqual, parseArgs } from "node:util";
import { sql, type ExtractTablesWithRelations, type SQL } from "drizzle-orm";
import type { PgDatabase } from "drizzle-orm/pg-core";
import { drizzle, type PostgresJsQueryResultHKT } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { loadRatingInputs, rateInputs, recomputeHealthRating } from "../lib/rating.js";
import { schemaObj, type Schema } from "./client.js";
import { findDefaultTest, type LinkScores } from "./default-tests.js";
import { isEntryPoint } from "./entry-point.js";
import {
  describeDifferingLinks,
  linkName,
  planLinks,
  type CopyLink,
  type DifferingLink,
  type KeptLink,
} from "./link-scores.js";
import { healthTestTypeOrgs, type HealthRating } from "./schema.js";

type Db = PgDatabase<PostgresJsQueryResultHKT, Schema, ExtractTablesWithRelations<Schema>>;

export interface MergeGroup {
  clubId: string;
  name: string;
  keepId: string;
  removeIds: string[];
}

export interface MergeReport {
  /** Whether the changes were made. */
  applied: boolean;
  /** Organizations before merging. */
  total: number;
  groups: MergeGroup[];
  /** Rows that refer to a copy being removed, by table or table.column. */
  moved: Record<string, number>;
  /** Test type links before and after; copies of one link become one. */
  links: { before: number; after: number };
  /** Links whose copies have different scores. */
  differingLinks: DifferingLink[];
  /** Links whose kept scores have no thresholds although the default has. */
  withoutThresholds: string[];
  /** Dogs whose rating the merge changes; null if it cannot be worked out yet. */
  ratingChanges: RatingChange[] | null;
  /** Tests of one club that look like the same one. They are not merged. */
  similarTests: SimilarTest[][];
  /** Reasons the merge cannot be done as it stands. Nothing is changed if there are any. */
  problems: string[];
}

export interface RatingChange {
  dogId: string;
  name: string;
  before: HealthRating;
  after: HealthRating;
}

export interface SimilarTest {
  id: string;
  name: string;
  shortName: string;
  added: string;
  isActive: boolean;
  clearances: number;
}

export interface MergeOptions {
  apply: boolean;
  /** Copies to keep, where copies have different details. */
  keep?: string[];
  /** `<test id>:<copy id>`: for this test, keep the scores this copy has. */
  scores?: string[];
  /** Give kept scores that have no thresholds the default ones. */
  defaultThresholds?: boolean;
}

/** Columns that are moved by a statement of their own. */
const REFERENCES = [
  "dog_registrations.organization_id",
  "dog_health_clearances.organization_id",
  "health_test_type_orgs.organization_id",
];

/** Details that must agree for one copy to stand in for the others. */
const DETAILS = ["type", "country", "website_url", "description", "is_active", "sort_order"] as const;

type OrgRow = { id: string; club_id: string; name: string } & Record<(typeof DETAILS)[number], unknown>;

interface Column {
  table: string;
  column: string;
  type: string;
}

const at = (c: Column) => sql`${sql.identifier(c.table)}.${sql.identifier(c.column)}`;

async function countRows(tx: Db, from: SQL): Promise<number> {
  const [row] = await tx.execute<{ n: number }>(sql`select count(*)::int as n from ${from}`);
  return row.n;
}

/** Columns of the public schema's tables with one of these types. */
async function columnsOfType(tx: Db, types: string[]): Promise<Column[]> {
  const rows = await tx.execute<{ table: string; column: string; type: string }>(sql`
    select c.table_name as "table", c.column_name as "column", c.udt_name as "type"
    from information_schema.columns c
    join information_schema.tables t using (table_schema, table_name)
    where c.table_schema = 'public' and t.table_type = 'BASE TABLE'
      and c.udt_name in ${types}
    order by 1, 2`);
  return [...rows];
}

/** Picks the copy to keep in each group: the one asked for, else the oldest. */
async function planGroups(tx: Db, keep: string[]) {
  const rows = await tx.execute<OrgRow>(sql`
    select * from organizations
    where (club_id, name) in (
      select club_id, name from organizations group by club_id, name having count(*) > 1
    )
    order by club_id, name, created_at, id`);

  const byName = new Map<string, OrgRow[]>();
  for (const row of rows) {
    const key = `${row.club_id} ${row.name}`;
    byName.set(key, [...(byName.get(key) ?? []), row]);
  }

  const unused = new Set(keep);
  const problems: string[] = [];
  const groups = [...byName.values()].map((copies): MergeGroup => {
    const [oldest] = copies;
    const asked = copies.filter((c) => unused.delete(c.id));
    if (asked.length > 1) throw new Error(`More than one copy of "${oldest.name}" to keep`);

    const differing = DETAILS.filter((d) => copies.some((c) => c[d] !== oldest[d]));
    if (differing.length > 0 && asked.length === 0) {
      const copyLines = copies.map(
        (c) => `\n    ${c.id}  ${differing.map((d) => `${d}: ${JSON.stringify(c[d])}`).join(", ")}`
      );
      problems.push(
        `Copies of "${oldest.name}" differ in ${differing.join(", ")}. Choose one with --keep <id>:${copyLines.join("")}`
      );
    }

    const keepId = (asked[0] ?? oldest).id;
    return {
      clubId: oldest.club_id,
      name: oldest.name,
      keepId,
      removeIds: copies.map((c) => c.id).filter((id) => id !== keepId),
    };
  });
  if (unused.size > 0) throw new Error(`Not a duplicated organization: ${[...unused].join(", ")}`);

  groups.sort((a, b) => a.clubId.localeCompare(b.clubId) || a.name.localeCompare(b.name));
  return { groups, problems };
}

/** Records that would become the same record, which only a person can sort out. */
async function findCollisions(tx: Db): Promise<string[]> {
  const checks = [
    { table: "dog_registrations", same: ["dog_id"], what: "the same dog" },
    {
      table: "dog_registrations",
      same: ["registration_number"],
      what: "the same registration number for different dogs",
      having: sql`and count(distinct r.dog_id) > 1`,
    },
    {
      table: "dog_health_clearances",
      same: ["dog_id", "health_test_type_id", "test_date", "is_preliminary"],
      what: "the same dog, test and date",
    },
  ];

  const problems: string[] = [];
  for (const { table, same, what, having } of checks) {
    const key = sql.join(same.map((c) => sql`r.${sql.identifier(c)}`), sql`, `);
    const rows = await tx.execute<{ ids: string[] }>(sql`
      select array_agg(r.id order by r.id) as ids
      from ${sql.identifier(table)} r
      left join org_merge m on m.old_id = r.organization_id
      group by coalesce(m.keep_id, r.organization_id), ${key}
      having count(*) > 1 ${having ?? sql``}`);
    for (const { ids } of rows) {
      problems.push(`${table} has ${what} under two copies. Correct or remove one of: ${ids.join(", ")}`);
    }
  }
  return problems;
}

const linkKey = (link: { health_test_type_id: string; organization_id: string }) =>
  `${link.health_test_type_id}:${link.organization_id}`;

/** The links of every duplicated organization, oldest copy first. */
async function loadCopyLinks(tx: Db, groups: MergeGroup[]): Promise<CopyLink[]> {
  const group = new Map(groups.flatMap((g) => [g.keepId, ...g.removeIds].map((id) => [id, g] as const)));
  const rows = await tx.execute<
    { copyId: string; added: string; clearances: number } & CopyLink["test"] & LinkScores
  >(sql`
    select t.id, t.name, t.short_name, t.description, t.category, t.sort_order,
      l.result_schema, l.confidence, l.thresholds,
      o.id as "copyId", to_char(o.created_at at time zone 'UTC', 'YYYY-MM-DD') as added,
      (select count(*)::int from dog_health_clearances c
        where c.health_test_type_id = l.health_test_type_id and c.organization_id = l.organization_id
      ) as clearances
    from health_test_type_orgs l
    join health_test_types t on t.id = l.health_test_type_id
    join organizations o on o.id = l.organization_id
    order by t.sort_order, t.name, t.id, o.name, o.created_at, o.id`);
  return rows.flatMap((r) => {
    const g = group.get(r.copyId);
    if (!g) return [];
    const { result_schema, confidence, thresholds, copyId, added, clearances, ...test } = r;
    const scores = { result_schema, confidence, thresholds };
    return [{ test, organization: g.name, copyId, keepId: g.keepId, added, clearances, scores }];
  });
}

/**
 * Rates every dog that has a clearance whose scores change, as it is and as it
 * will be. Other dogs' ratings cannot change.
 */
async function findRatingChanges(tx: Db, copyLinks: CopyLink[], kept: KeptLink[]): Promise<RatingChange[]> {
  const pairs = await tx.execute<{ old_id: string; keep_id: string }>(sql`select * from org_merge`);
  const keepers = new Map(pairs.map((p) => [p.old_id, p.keep_id]));
  const keeperOf = (id: string) => keepers.get(id) ?? id;
  const merged = new Set([...keepers.keys(), ...keepers.values()]);

  const before = new Map(copyLinks.map((l) => [`${l.test.id}:${l.copyId}`, l.scores]));
  const after = new Map(kept.map((l) => [`${l.testId}:${l.keepId}`, l.scores]));

  const used = await tx.execute<{
    dog_id: string;
    name: string;
    health_test_type_id: string;
    organization_id: string;
  }>(sql`
    select distinct c.dog_id, d.registered_name as name, c.health_test_type_id, c.organization_id
    from dog_health_clearances c join dogs d on d.id = c.dog_id
    where c.status = 'approved' and not c.is_preliminary
    order by name, c.dog_id`);
  const affected = new Map<string, string>();
  for (const row of used) {
    if (!merged.has(row.organization_id)) continue;
    const kept = after.get(linkKey({ ...row, organization_id: keeperOf(row.organization_id) }));
    if (!isDeepStrictEqual(before.get(linkKey(row)), kept)) affected.set(row.dog_id, row.name);
  }

  const keptLinks = kept.map((l) => ({
    health_test_type_id: l.testId,
    organization_id: l.keepId,
    ...l.scores,
  }));
  const compare = async ([dogId, name]: [string, string]): Promise<RatingChange[]> => {
    const inputs = await loadRatingInputs(tx, dogId);
    if (!inputs) return [];
    const ratedBefore = rateInputs(inputs);
    const ratedAfter = rateInputs({
      ...inputs,
      clearances: inputs.clearances.map((c) => ({ ...c, organization_id: keeperOf(c.organization_id) })),
      links: [...inputs.links.filter((l) => !merged.has(l.organization_id)), ...keptLinks],
    });
    // Merging does not change which clearances count, so a dog not rated before is not rated after.
    if (!ratedBefore || !ratedAfter) return [];
    const same = isDeepStrictEqual(ratedBefore, { ...ratedAfter, computed_at: ratedBefore.computed_at });
    return same ? [] : [{ dogId, name, before: ratedBefore, after: ratedAfter }];
  };
  // Sent together over the one connection, as writes are locked out meanwhile.
  return (await Promise.all([...affected].map(compare))).flat();
}

/** Tests that started as the same default, or have the same name: one was probably renamed. */
async function findSimilarTests(tx: Db): Promise<SimilarTest[][]> {
  const rows = await tx.execute<
    CopyLink["test"] & { club_id: string; is_active: boolean; added: string; clearances: number }
  >(sql`
    select t.*, to_char(t.created_at at time zone 'UTC', 'YYYY-MM-DD') as added,
      (select count(*)::int from dog_health_clearances c where c.health_test_type_id = t.id) as clearances
    from health_test_types t order by t.club_id, t.sort_order, t.created_at, t.id`);
  const alike = new Map<string, SimilarTest[]>();
  for (const t of rows) {
    const key = `${t.club_id} ${findDefaultTest(t)?.name ?? t.name}`.toLowerCase();
    const test = {
      id: t.id,
      name: t.name,
      shortName: t.short_name,
      added: t.added,
      isActive: t.is_active,
      clearances: t.clearances,
    };
    alike.set(key, [...(alike.get(key) ?? []), test]);
  }
  return [...alike.values()].filter((tests) => tests.length > 1);
}

async function plan(tx: Db, { keep = [], scores = [], defaultThresholds = false }: MergeOptions) {
  const { groups, problems } = await planGroups(tx, keep);

  await tx.execute(
    sql`create temp table if not exists org_merge (old_id uuid primary key, keep_id uuid not null) on commit drop`
  );
  await tx.execute(sql`delete from org_merge`);
  const pairs = groups.flatMap((g) => g.removeIds.map((id) => sql`(${id}::uuid, ${g.keepId}::uuid)`));
  if (pairs.length > 0) await tx.execute(sql`insert into org_merge values ${sql.join(pairs, sql`, `)}`);

  problems.push(...(await findCollisions(tx)));

  const moved: Record<string, number> = {};
  for (const table of ["dog_registrations", "dog_health_clearances"]) {
    const n = await countRows(
      tx,
      sql`${sql.identifier(table)} where organization_id in (select old_id from org_merge)`
    );
    if (n > 0) moved[table] = n;
  }

  for (const column of await columnsOfType(tx, ["uuid"])) {
    const name = `${column.table}.${column.column}`;
    if (name === "organizations.id" || REFERENCES.includes(name)) continue;
    const n = await countRows(
      tx,
      sql`${sql.identifier(column.table)} where ${at(column)} in (select old_id from org_merge)`
    );
    if (n > 0) problems.push(`${name} refers to organizations, and this script does not know how to move it`);
  }

  // Ids inside JSON and text: pending payments, for one, are replayed into records later.
  const embedded: Column[] = [];
  for (const column of await columnsOfType(tx, ["json", "jsonb", "text", "varchar"])) {
    if (column.table === "health_statistics_cache") continue; // recomputed, not edited
    const n = await countRows(
      tx,
      sql`${sql.identifier(column.table)} where exists (
        select 1 from org_merge m where position(m.old_id::text in ${at(column)}::text) > 0)`
    );
    if (n === 0) continue;
    moved[`${column.table}.${column.column}`] = n;
    embedded.push(column);
  }

  const copyLinks = await loadCopyLinks(tx, groups);
  const links = planLinks(copyLinks, scores, defaultThresholds);
  for (const link of links.differing) {
    if (link.keep !== null) continue;
    problems.push(`${link.test}, graded by ${link.organization}: choose which scores to keep (see above)`);
  }

  const linksBefore = await countRows(tx, sql`health_test_type_orgs`);
  const linkCount = new Set(copyLinks.map((l) => `${l.test.id}:${l.keepId}`)).size;

  const report: MergeReport = {
    applied: false,
    total: await countRows(tx, sql`organizations`),
    groups,
    moved,
    links: { before: linksBefore, after: linksBefore - copyLinks.length + linkCount },
    differingLinks: links.differing,
    withoutThresholds: links.withoutThresholds,
    ratingChanges: problems.length === 0 ? await findRatingChanges(tx, copyLinks, links.kept) : null,
    similarTests: await findSimilarTests(tx),
    problems,
  };
  return { report, embedded, kept: links.kept };
}

async function merge(tx: Db, embedded: Column[], kept: KeptLink[]) {
  await tx.execute(sql`
    delete from health_test_type_orgs
    where organization_id in (select old_id from org_merge union select keep_id from org_merge)`);
  if (kept.length > 0) {
    await tx.insert(healthTestTypeOrgs).values(
      kept.map((l) => ({ health_test_type_id: l.testId, organization_id: l.keepId, ...l.scores }))
    );
  }

  for (const table of ["dog_registrations", "dog_health_clearances"]) {
    await tx.execute(sql`
      update ${sql.identifier(table)} r set organization_id = m.keep_id
      from org_merge m where m.old_id = r.organization_id`);
  }

  for (const column of embedded) {
    const table = sql.identifier(column.table);
    const found = await tx.execute<{ old_id: string; keep_id: string }>(sql`
      select distinct m.old_id, m.keep_id from org_merge m
      join ${table} on position(m.old_id::text in ${at(column)}::text) > 0`);
    for (const { old_id, keep_id } of found) {
      await tx.execute(sql`
        update ${table}
        set ${sql.identifier(column.column)} =
          replace(${at(column)}::text, ${old_id}, ${keep_id})::${sql.raw(column.type)}
        where position(${old_id} in ${at(column)}::text) > 0`);
    }
  }

  // It lists each copy separately. The next visit to the statistics page recomputes it.
  await tx.execute(sql`
    delete from health_statistics_cache c
    where exists (select 1 from org_merge m where position(m.old_id::text in c.data::text) > 0)`);

  await tx.execute(sql`delete from organizations where id in (select old_id from org_merge)`);
}

/** Blocks writes, not reads, so nothing starts using a copy while it is being removed. */
async function lockTables(tx: Db) {
  const tables = await tx.execute<{ name: string }>(sql`
    select table_name as name from information_schema.tables
    where table_schema = 'public' and table_type = 'BASE TABLE' order by 1`);
  await tx.execute(sql`set local lock_timeout = '10s'`);
  const names = sql.join(tables.map((t) => sql.identifier(t.name)), sql`, `);
  await tx.execute(sql`lock table ${names} in share row exclusive mode`);
}

const recordCounts = async (tx: Db) =>
  JSON.stringify([
    await countRows(tx, sql`dog_registrations`),
    await countRows(tx, sql`dog_health_clearances`),
  ]);

export async function mergeDuplicateOrganizations(
  db: Db,
  options: MergeOptions
): Promise<MergeReport> {
  const { apply } = options;
  return db.transaction(async (tx) => {
    if (apply) await lockTables(tx);
    const { report, embedded, kept } = await plan(tx, options);
    if (!apply || report.problems.length > 0 || report.groups.length === 0) return report;

    const recordsBefore = await recordCounts(tx);
    await merge(tx, embedded, kept);

    const linksAfter = await countRows(tx, sql`health_test_type_orgs`);
    if ((await recordCounts(tx)) !== recordsBefore || linksAfter !== report.links.after) {
      throw new Error("The number of records or links is not what was expected. Nothing was changed.");
    }
    await Promise.all((report.ratingChanges ?? []).map(({ dogId }) => recomputeHealthRating(tx, dogId)));
    return { ...report, applied: true };
  });
}

const describeRating = (r: HealthRating) => `${r.color} ${r.score}${r.auto_dq ? " (auto DQ)" : ""}`;

export function describeReport(report: MergeReport): string {
  const lines: string[] = [];
  const section = (title: string, items: string[]) => {
    if (items.length > 0) lines.push("", title, ...items.map((item) => (item ? `  ${item}` : "")));
  };

  const removed = report.groups.reduce((n, g) => n + g.removeIds.length, 0);
  lines.push(`Organizations: ${report.total}, of which ${removed} are extra copies of ${report.groups.length}`);
  lines.push(...report.groups.map((g) => `  ${g.name}: keep ${g.keepId}, remove ${g.removeIds.length}`));
  section(
    "Rows moved to the kept copy:",
    Object.entries(report.moved).map(([where, n]) => `${where}: ${n}`)
  );
  lines.push("", `Test type links: ${report.links.before} become ${report.links.after}`);

  section(
    "Tests that look like the same one. They are NOT merged; this is only for your information:",
    report.similarTests.flatMap((tests) =>
      tests.map(
        (t, i) =>
          `${i === 0 ? "-" : " "} ${linkName({ name: t.name, short_name: t.shortName })}, added ${t.added}${
            t.isActive ? "" : ", inactive"
          }: ${t.clearances} clearances`
      )
    )
  );
  for (const { title, lines } of describeDifferingLinks(report.differingLinks)) section(title, lines);
  section(
    "Kept scores that have no thresholds. The test editor used to erase them on every save.\n" +
      "Without --default-thresholds they stay without, and give no auto DQ or poor rating:",
    report.withoutThresholds
  );

  if (report.groups.length > 0) {
    const changes = report.ratingChanges;
    if (changes === null) lines.push("", "Dogs' ratings: compared once the problems below are resolved.");
    else if (changes.length === 0) lines.push("", "Dogs' ratings: none change.");
    else {
      section(
        `Dogs' ratings: ${changes.length} change:`,
        changes.map((c) => `${c.name} (${c.dogId}): ${describeRating(c.before)} -> ${describeRating(c.after)}`)
      );
    }
  }

  section("Cannot merge until these are resolved:", report.problems.map((p) => `- ${p}`));
  lines.push("");
  if (report.applied) lines.push("Merged.");
  else lines.push(report.groups.length === 0 ? "Nothing to merge." : "Nothing was changed.");
  return lines.join("\n");
}

async function main() {
  const { values } = parseArgs({
    options: {
      apply: { type: "boolean", default: false },
      keep: { type: "string", multiple: true },
      scores: { type: "string", multiple: true },
      "default-thresholds": { type: "boolean" },
    },
  });
  const { DATABASE_URL } = process.env;
  if (!DATABASE_URL) throw new Error("DATABASE_URL is required");

  const { host, pathname } = new URL(DATABASE_URL);
  console.log(`Database: ${host}${pathname}${values.apply ? "" : " (dry run)"}`);

  const client = postgres(DATABASE_URL, { max: 1 });
  try {
    const report = await mergeDuplicateOrganizations(drizzle(client, { schema: schemaObj }), {
      ...values,
      defaultThresholds: values["default-thresholds"],
    });
    console.log(describeReport(report));
    if (report.problems.length > 0) process.exitCode = 1;
  } finally {
    await client.end();
  }
}

if (isEntryPoint(import.meta.url)) {
  main().catch((err) => {
    console.error("Merge failed:", (err as Error).message);
    process.exit(1);
  });
}
