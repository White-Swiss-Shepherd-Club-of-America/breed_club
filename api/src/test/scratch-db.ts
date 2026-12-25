import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { createTestDb, TEST_DATABASE_URL, type TestDb } from "./db.js";

const MIGRATIONS = fileURLToPath(new URL("../db/migrations", import.meta.url));

export interface ScratchDb {
  db: TestDb;
  /** Applies every migration that has not run yet. */
  migrateToLatest(): Promise<void>;
  drop(): Promise<void>;
}

/**
 * A database of its own on the test server. With `stopBefore` it is migrated only
 * as far as the migration before that one, so a test can hold data it forbids.
 * Such a database lacks what later migrations add, and so what fixtures may insert.
 */
export async function createScratchDb(stopBefore?: string): Promise<ScratchDb> {
  const name = `scratch_${randomUUID().replaceAll("-", "")}`;
  const admin = postgres(TEST_DATABASE_URL, { max: 1 });
  await admin.unsafe(`create database ${name}`);

  const url = new URL(TEST_DATABASE_URL);
  url.pathname = `/${name}`;
  const db = createTestDb(url.href);

  const partial = mkdtempSync(join(tmpdir(), "migrations-"));
  try {
    cpSync(MIGRATIONS, partial, { recursive: true });
    const journalPath = join(partial, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8"));
    if (stopBefore) {
      const end = journal.entries.findIndex((e: { tag: string }) => e.tag === stopBefore);
      if (end === -1) throw new Error(`No migration named ${stopBefore}`);
      journal.entries = journal.entries.slice(0, end);
      writeFileSync(journalPath, JSON.stringify(journal));
    }
    await migrate(db, { migrationsFolder: partial });
  } finally {
    rmSync(partial, { recursive: true, force: true });
  }

  return {
    db,
    migrateToLatest: () => migrate(db, { migrationsFolder: MIGRATIONS }),
    async drop() {
      await db.$client.end({ timeout: 5 });
      await admin.unsafe(`drop database ${name} with (force)`);
      await admin.end({ timeout: 5 });
    },
  };
}

/** A fully migrated database in which organizations may still exist more than once. */
export async function createDbWithDuplicatesAllowed(): Promise<ScratchDb> {
  const scratch = await createScratchDb();
  await scratch.db.$client`drop index idx_organizations_club_name`;
  return scratch;
}
