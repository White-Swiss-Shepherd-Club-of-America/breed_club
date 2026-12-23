-- Existing duplicates are not merged here: that moves health records, and
-- migrations run unattended. See merge-duplicate-organizations.ts.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "organizations" GROUP BY "club_id", "name" HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'Some organizations exist more than once. Back up the database, run src/db/merge-duplicate-organizations.ts, then migrate again.';
  END IF;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX "idx_organizations_club_name" ON "organizations" USING btree ("club_id","name");
