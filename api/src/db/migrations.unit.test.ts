import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

/**
 * Drizzle runs a migration only if its `when` is later than that of the last one
 * applied, and skips it silently otherwise. Branches that each add a migration
 * can merge into an order where one never runs.
 */
it("lists migrations in the order drizzle will run them", () => {
  const journal = JSON.parse(
    readFileSync(new URL("./migrations/meta/_journal.json", import.meta.url), "utf8")
  );
  const times: number[] = journal.entries.map((e: { when: number }) => e.when);
  expect(times).toEqual([...new Set(times)].sort((a, b) => a - b));
});
