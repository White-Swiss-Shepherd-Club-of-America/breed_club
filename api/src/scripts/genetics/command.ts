/** What the map commands share: the database and club from the environment, as db:seed has. */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { eq } from "drizzle-orm";
import { createDb, type Database } from "../../db/client.js";
import { clubs } from "../../db/schema.js";

export interface CommandContext {
  db: Database;
  clubId: string;
  /** Where relative paths start. */
  cwd: string;
  out: (text: string) => void;
  log: (text: string) => void;
}

/** Runs `command` if the module at `url` is the script node was started with. */
export function asScript(
  url: string,
  command: (args: string[], context: CommandContext) => Promise<void>
) {
  if (!process.argv[1] || url !== pathToFileURL(resolve(process.argv[1])).href) return;
  const main = async () => {
    const { DATABASE_URL, CLUB_SLUG, INIT_CWD } = process.env;
    if (!DATABASE_URL) throw new Error("DATABASE_URL is required");
    if (!CLUB_SLUG) throw new Error("CLUB_SLUG is required (the slug of the club)");
    const { db, close } = await createDb(DATABASE_URL);
    try {
      const [club] = await db.select({ id: clubs.id }).from(clubs).where(eq(clubs.slug, CLUB_SLUG));
      if (!club) throw new Error(`Club "${CLUB_SLUG}" not found`);
      await command(process.argv.slice(2), {
        db,
        clubId: club.id,
        // npm runs scripts in api/; paths are meant from where npm was called.
        cwd: INIT_CWD ?? process.cwd(),
        out: (text) => console.log(text),
        log: (text) => console.error(text),
      });
    } finally {
      await close();
    }
  };
  main().catch((err) => {
    console.error((err as Error).message);
    process.exit(1);
  });
}
