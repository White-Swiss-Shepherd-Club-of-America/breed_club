CREATE TABLE "dog_genetic_results" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"dog_id" uuid NOT NULL,
	"call_rate" real NOT NULL,
	"heterozygosity" real NOT NULL,
	"froh" real NOT NULL,
	"x_heterozygosity" real,
	"y_call_rate" real,
	"method_version" integer NOT NULL,
	"map_id" uuid,
	"x" real,
	"y" real,
	"z" real,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dog_genetic_results_dog_id_unique" UNIQUE("dog_id")
);
--> statement-breakpoint
CREATE TABLE "dog_genotypes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"dog_id" uuid NOT NULL,
	"marker_list_id" uuid NOT NULL,
	"genotypes" "bytea" NOT NULL,
	"genotype_hash" varchar(64) NOT NULL,
	"core_list_id" uuid NOT NULL,
	"core_genotypes" "bytea" NOT NULL,
	"fingerprint" "bytea" NOT NULL,
	"original_key" varchar(500) NOT NULL,
	"original_hash" varchar(64) NOT NULL,
	"sample_number" varchar(100),
	"uploaded_by" uuid NOT NULL,
	"consented_by" uuid NOT NULL,
	"consented_at" timestamp with time zone NOT NULL,
	"consent_version" varchar(20) NOT NULL,
	"research_consent" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dog_genotypes_dog_id_unique" UNIQUE("dog_id")
);
--> statement-breakpoint
CREATE TABLE "genetic_map_indexes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"map_id" uuid NOT NULL,
	"marker_list_id" uuid NOT NULL,
	"data" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "genetic_maps" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"club_id" uuid NOT NULL,
	"checksum" varchar(64) NOT NULL,
	"label" varchar(255) NOT NULL,
	"version" varchar(50) NOT NULL,
	"is_preliminary" boolean DEFAULT false NOT NULL,
	"is_active" boolean DEFAULT false NOT NULL,
	"founder_count" integer NOT NULL,
	"contents" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "genetic_marker_lists" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lab" varchar(20) NOT NULL,
	"checksum" varchar(64) NOT NULL,
	"marker_count" integer NOT NULL,
	"chrom_pos" "bytea" NOT NULL,
	"names" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "genetic_marker_lists_checksum_unique" UNIQUE("checksum")
);
--> statement-breakpoint
CREATE TABLE "parentage_checks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"dog_id" uuid NOT NULL,
	"parent_id" uuid NOT NULL,
	"role" varchar(10) NOT NULL,
	"dog_hash" varchar(64) NOT NULL,
	"parent_hash" varchar(64) NOT NULL,
	"compared" integer NOT NULL,
	"opposite_pct" real NOT NULL,
	"trio_pct" real,
	"verdict" varchar(20) NOT NULL,
	"outcome" varchar(20),
	"note" text,
	"reviewed_by" uuid,
	"reviewed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "members" ADD COLUMN "can_view_genetics" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "dog_genetic_results" ADD CONSTRAINT "dog_genetic_results_dog_id_dogs_id_fk" FOREIGN KEY ("dog_id") REFERENCES "public"."dogs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dog_genetic_results" ADD CONSTRAINT "dog_genetic_results_map_id_genetic_maps_id_fk" FOREIGN KEY ("map_id") REFERENCES "public"."genetic_maps"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dog_genotypes" ADD CONSTRAINT "dog_genotypes_dog_id_dogs_id_fk" FOREIGN KEY ("dog_id") REFERENCES "public"."dogs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dog_genotypes" ADD CONSTRAINT "dog_genotypes_marker_list_id_genetic_marker_lists_id_fk" FOREIGN KEY ("marker_list_id") REFERENCES "public"."genetic_marker_lists"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dog_genotypes" ADD CONSTRAINT "dog_genotypes_core_list_id_genetic_marker_lists_id_fk" FOREIGN KEY ("core_list_id") REFERENCES "public"."genetic_marker_lists"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dog_genotypes" ADD CONSTRAINT "dog_genotypes_uploaded_by_members_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "public"."members"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dog_genotypes" ADD CONSTRAINT "dog_genotypes_consented_by_members_id_fk" FOREIGN KEY ("consented_by") REFERENCES "public"."members"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "genetic_map_indexes" ADD CONSTRAINT "genetic_map_indexes_map_id_genetic_maps_id_fk" FOREIGN KEY ("map_id") REFERENCES "public"."genetic_maps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "genetic_map_indexes" ADD CONSTRAINT "genetic_map_indexes_marker_list_id_genetic_marker_lists_id_fk" FOREIGN KEY ("marker_list_id") REFERENCES "public"."genetic_marker_lists"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "genetic_maps" ADD CONSTRAINT "genetic_maps_club_id_clubs_id_fk" FOREIGN KEY ("club_id") REFERENCES "public"."clubs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "parentage_checks" ADD CONSTRAINT "parentage_checks_dog_id_dogs_id_fk" FOREIGN KEY ("dog_id") REFERENCES "public"."dogs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "parentage_checks" ADD CONSTRAINT "parentage_checks_parent_id_dogs_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."dogs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "parentage_checks" ADD CONSTRAINT "parentage_checks_reviewed_by_members_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."members"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_dog_genotypes_core_list" ON "dog_genotypes" USING btree ("core_list_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_genetic_map_indexes_map_list" ON "genetic_map_indexes" USING btree ("map_id","marker_list_id");--> statement-breakpoint
CREATE INDEX "idx_genetic_maps_club" ON "genetic_maps" USING btree ("club_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_genetic_maps_club_active" ON "genetic_maps" USING btree ("club_id") WHERE "genetic_maps"."is_active";--> statement-breakpoint
CREATE UNIQUE INDEX "idx_parentage_checks_dog_parent_role" ON "parentage_checks" USING btree ("dog_id","parent_id","role");--> statement-breakpoint
CREATE INDEX "idx_parentage_checks_parent" ON "parentage_checks" USING btree ("parent_id");