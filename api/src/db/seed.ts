/**
 * Seed script: populates organizations and health test types for a club.
 *
 * The club must already exist (created via setup script or admin UI).
 * This script loads reference data under that club.
 *
 * Usage: DATABASE_URL=... CLUB_SLUG=wssca npx tsx src/db/seed.ts
 */

import { eq } from "drizzle-orm";
import { createDb, type Database } from "./client.js";
import { isEntryPoint } from "./entry-point.js";
import { DEFAULT_TESTS, findDefaultTest } from "./default-tests.js";
import { clubs, organizations, healthTestTypes, healthTestTypeOrgs, healthRatingConfigs, healthConditionTypes } from "./schema.js";

export async function seedClub(db: Database, clubSlug: string) {
  console.log(`Seeding reference data for club: ${clubSlug}\n`);

  // ─── Look up existing club ────────────────────────────────────────────

  const club = await db.select().from(clubs).where(eq(clubs.slug, clubSlug)).limit(1);
  if (club.length === 0) {
    throw new Error(`Club "${clubSlug}" not found. Create it first with the setup script.`);
  }
  const clubId = club[0]!.id;
  console.log(`Found club: ${club[0]!.name} (${clubId})`);

  // ─── Organizations ────────────────────────────────────────────────────

  const orgData = [
    // Health testing orgs
    { name: "OFA", type: "health_testing", country: "US", website_url: "https://ofa.org", description: "Orthopedic Foundation for Animals", sort_order: 1 },
    { name: "PennHIP", type: "health_testing", country: "US", website_url: "https://antechimagingservices.com/pennhip/", description: "University of Pennsylvania Hip Improvement Program", sort_order: 2 },
    { name: "CAER", type: "health_testing", country: "US", website_url: "https://www.ofa.org/diseases/eye-certification", description: "Companion Animal Eye Registry", sort_order: 3 },
    { name: "CHIC", type: "health_testing", country: "US", website_url: "https://www.ofa.org/about/chic-program", description: "Canine Health Information Center", sort_order: 4 },
    { name: "Embark", type: "health_testing", country: "US", website_url: "https://embarkvet.com", description: "Embark Veterinary DNA testing", sort_order: 5 },
    { name: "Wisdom Panel", type: "health_testing", country: "US", website_url: "https://www.wisdompanel.com", description: "Mars Veterinary DNA testing", sort_order: 6 },
    { name: "Animal Genetics", type: "health_testing", country: "US", website_url: "https://www.animalgenetics.us", description: "Animal Genetics DNA testing lab", sort_order: 7 },
    { name: "UC Davis VGL", type: "health_testing", country: "US", website_url: "https://vgl.ucdavis.edu", description: "UC Davis Veterinary Genetics Lab", sort_order: 8 },

    // Grading bodies (non-US hip/elbow schemes)
    { name: "BVA/KC", type: "grading_body", country: "GB", website_url: "https://www.bva.co.uk", description: "British Veterinary Association / Kennel Club hip & elbow scheme", sort_order: 20 },
    { name: "SV", type: "grading_body", country: "DE", website_url: "https://www.schaeferhunde.de", description: "Verein fur Deutsche Schaferhunde (German a-stamp)", sort_order: 21 },

    // Kennel clubs
    { name: "AKC", type: "kennel_club", country: "US", website_url: "https://www.akc.org", description: "American Kennel Club", sort_order: 30 },
    { name: "UKC", type: "kennel_club", country: "US", website_url: "https://www.ukcdogs.com", description: "United Kennel Club", sort_order: 31 },
    { name: "FCI", type: "kennel_club", country: null, website_url: "https://www.fci.be", description: "Federation Cynologique Internationale", sort_order: 32 },
    { name: "CKC", type: "kennel_club", country: "CA", website_url: "https://www.ckc.ca", description: "Canadian Kennel Club", sort_order: 33 },
    { name: "KC", type: "kennel_club", country: "GB", website_url: "https://www.thekennelclub.org.uk", description: "The Kennel Club (UK)", sort_order: 34 },
    { name: "SKG", type: "kennel_club", country: "CH", website_url: "https://www.skg.ch", description: "Schweizerische Kynologische Gesellschaft (Swiss)", sort_order: 35 },
    { name: "VDH", type: "kennel_club", country: "DE", website_url: "https://www.vdh.de", description: "Verband fur das Deutsche Hundewesen (German)", sort_order: 36 },
    { name: "SCC", type: "kennel_club", country: "FR", website_url: "https://www.centrale-canine.fr", description: "Societe Centrale Canine (France)", sort_order: 37 },

    // Pedigree databases
    { name: "Pedigree Database", type: "pedigree_database", country: null, website_url: "https://www.pedigreedatabase.com", description: "International pedigree database", sort_order: 50 },
    { name: "K9Data", type: "pedigree_database", country: null, website_url: "https://www.k9data.com", description: "K9 pedigree database", sort_order: 51 },
  ] as const;

  const insertedOrgs = await db
    .insert(organizations)
    .values(orgData.map((o) => ({ ...o, club_id: clubId })))
    // Existing rows are left alone, so edits a club made to them survive.
    .onConflictDoNothing({ target: [organizations.club_id, organizations.name] })
    .returning();

  // Build a name→id lookup from whatever is in the DB for this club
  const allOrgs = await db.select().from(organizations).where(eq(organizations.club_id, clubId));
  const orgByName: Record<string, string> = {};
  for (const o of allOrgs) {
    orgByName[o.name] = o.id;
  }
  console.log(`Organizations: ${insertedOrgs.length} inserted, ${allOrgs.length} total`);

  // ─── Health Test Types ────────────────────────────────────────────────

  // A default test is added only if the club has none that started as it. One the
  // club renamed is the club's own from then on, and its links are left alone.
  const existingTests = await db
    .select()
    .from(healthTestTypes)
    .where(eq(healthTestTypes.club_id, clubId))
    .orderBy(healthTestTypes.created_at, healthTestTypes.id);

  let insertedCount = 0;
  for (const defaultTest of DEFAULT_TESTS) {
    const { grading_orgs, ...data } = defaultTest;

    let testTypeId = existingTests.find((t) => t.short_name === data.short_name)?.id;
    if (!testTypeId) {
      const renamed = existingTests.find((t) => findDefaultTest(t) === defaultTest);
      if (renamed) {
        console.log(`  ${data.short_name} → left alone, the club has it as "${renamed.name}" (${renamed.short_name})`);
        continue;
      }
      const [testType] = await db
        .insert(healthTestTypes)
        .values({ ...data, club_id: clubId })
        .returning();
      testTypeId = testType!.id;
      insertedCount++;
    }

    const orgLinks = grading_orgs.flatMap(({ name, ...scores }) => {
      const orgId = orgByName[name];
      if (!orgId) {
        console.warn(`  Warning: org "${name}" not found for test "${data.name}"`);
        return [];
      }
      return [{ health_test_type_id: testTypeId, organization_id: orgId, ...scores }];
    });

    // An existing link keeps its scores, which the club may have changed. So new
    // defaults in a later release do not reach it: change those in the test editor.
    const added =
      orgLinks.length > 0
        ? await db.insert(healthTestTypeOrgs).values(orgLinks).onConflictDoNothing().returning()
        : [];

    console.log(`  ${data.short_name} → ${added.length} grading orgs added, ${orgLinks.length - added.length} kept`);
  }

  console.log(`\nHealth test types: ${insertedCount} inserted, ${existingTests.length} already existed`);

  // ─── Health Rating Config ──────────────────────────────────────────

  const [ratingConfig] = await db
    .insert(healthRatingConfigs)
    .values({
      club_id: clubId,
      category_weights: {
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
      },
      critical_categories: ["hips", "genetics", "elbows"],
      score_thresholds: { red: 20, orange: 40, yellow: 60, green: 95 },
    })
    .onConflictDoNothing()
    .returning();

  if (ratingConfig) {
    console.log("Health rating config: created");
  } else {
    console.log("Health rating config: already exists");
  }

  // ─── Health Condition Types ───────────────────────────────────────────

  const conditionTypeData: Array<{
    name: string;
    category: string;
    description?: string;
    is_hereditary: boolean;
    sort_order: number;
  }> = [
    // Reproductive
    { name: "Pyometra", category: "reproductive", description: "Uterine infection requiring surgical or medical treatment", is_hereditary: false, sort_order: 10 },
    { name: "Cryptorchidism (monorchid)", category: "reproductive", description: "One undescended testicle — hereditary predisposition suspected", is_hereditary: true, sort_order: 11 },
    { name: "Cryptorchidism (bilateral)", category: "reproductive", description: "Both testicles undescended — hereditary predisposition suspected", is_hereditary: true, sort_order: 12 },
    { name: "False pregnancy (pseudopregnancy)", category: "reproductive", description: "Repeated or severe pseudopregnancy", is_hereditary: false, sort_order: 13 },
    { name: "Brucellosis", category: "reproductive", description: "Bacterial infection (Brucella canis) — serious breeding/kennel risk", is_hereditary: false, sort_order: 14 },
    { name: "Infertility", category: "reproductive", description: "Inability to conceive or sire offspring", is_hereditary: false, sort_order: 15 },
    { name: "Dystocia", category: "reproductive", description: "Difficult whelping requiring veterinary intervention", is_hereditary: false, sort_order: 16 },

    // Neurological
    { name: "Idiopathic epilepsy", category: "neurological", description: "Seizure disorder with no identifiable underlying cause", is_hereditary: true, sort_order: 20 },
    { name: "Cauda equina syndrome", category: "neurological", description: "Lumbosacral compression causing hind-end neurological signs", is_hereditary: false, sort_order: 21 },
    { name: "Degenerative lumbosacral stenosis", category: "neurological", description: "Progressive narrowing of the lumbosacral spinal canal", is_hereditary: false, sort_order: 22 },

    // Musculoskeletal
    { name: "Cruciate ligament rupture", category: "musculoskeletal", description: "Cranial cruciate ligament (CCL/ACL) tear", is_hereditary: false, sort_order: 30 },
    { name: "Osteochondrosis dissecans (OCD)", category: "musculoskeletal", description: "Cartilage defect, commonly shoulder or hock", is_hereditary: false, sort_order: 31 },
    { name: "Panosteitis", category: "musculoskeletal", description: "Self-limiting inflammatory bone condition in young dogs", is_hereditary: false, sort_order: 32 },
    { name: "Spondylosis deformans", category: "musculoskeletal", description: "Degenerative bridging osteophytes along the spine", is_hereditary: false, sort_order: 33 },

    // Cardiac
    { name: "Dilated cardiomyopathy (DCM)", category: "cardiac", description: "Enlarged, weakened heart muscle", is_hereditary: true, sort_order: 40 },
    { name: "Arrhythmia", category: "cardiac", description: "Irregular heart rhythm", is_hereditary: false, sort_order: 41 },

    // Cancer / Neoplasia
    { name: "Hemangiosarcoma", category: "cancer", description: "Aggressive vascular malignancy, often splenic or cardiac", is_hereditary: false, sort_order: 50 },
    { name: "Osteosarcoma", category: "cancer", description: "Primary bone cancer", is_hereditary: false, sort_order: 51 },
    { name: "Lymphoma", category: "cancer", description: "Cancer of lymphatic tissue (lymphosarcoma)", is_hereditary: false, sort_order: 52 },
    { name: "Mast cell tumor", category: "cancer", description: "Common skin/subcutaneous malignancy", is_hereditary: false, sort_order: 53 },

    // Dermatological
    { name: "Environmental allergies", category: "dermatological", description: "Atopic dermatitis from environmental allergens", is_hereditary: true, sort_order: 60 },
    { name: "Food allergies", category: "dermatological", description: "Adverse food reaction causing skin or GI signs", is_hereditary: false, sort_order: 61 },
    { name: "Autoimmune skin disease (pemphigus)", category: "dermatological", description: "Immune-mediated blistering skin disorder", is_hereditary: false, sort_order: 62 },

    // Gastrointestinal
    { name: "Exocrine pancreatic insufficiency (EPI)", category: "gastrointestinal", description: "Insufficient digestive enzyme production by the pancreas", is_hereditary: true, sort_order: 70 },
    { name: "Gastric dilatation-volvulus (GDV/bloat)", category: "gastrointestinal", description: "Life-threatening stomach twisting", is_hereditary: false, sort_order: 71 },
    { name: "Inflammatory bowel disease (IBD)", category: "gastrointestinal", description: "Chronic intestinal inflammation", is_hereditary: false, sort_order: 72 },

    // Endocrine
    { name: "Hypothyroidism", category: "endocrine", description: "Underactive thyroid gland", is_hereditary: true, sort_order: 80 },
    { name: "Addison's disease", category: "endocrine", description: "Hypoadrenocorticism — adrenal insufficiency", is_hereditary: true, sort_order: 81 },
    { name: "Cushing's disease", category: "endocrine", description: "Hyperadrenocorticism — excess cortisol", is_hereditary: false, sort_order: 82 },

    // Immune / Autoimmune
    { name: "Immune-mediated hemolytic anemia (IMHA)", category: "immune", description: "Autoimmune destruction of red blood cells", is_hereditary: false, sort_order: 90 },
    { name: "Immune-mediated thrombocytopenia (ITP)", category: "immune", description: "Autoimmune destruction of platelets", is_hereditary: false, sort_order: 91 },

    // "Other" catch-alls for each category
    { name: "Other reproductive condition", category: "reproductive", is_hereditary: false, sort_order: 99 },
    { name: "Other neurological condition", category: "neurological", is_hereditary: false, sort_order: 99 },
    { name: "Other musculoskeletal condition", category: "musculoskeletal", is_hereditary: false, sort_order: 99 },
    { name: "Other cardiac condition", category: "cardiac", is_hereditary: false, sort_order: 99 },
    { name: "Other cancer / neoplasia", category: "cancer", is_hereditary: false, sort_order: 99 },
    { name: "Other dermatological condition", category: "dermatological", is_hereditary: false, sort_order: 99 },
    { name: "Other gastrointestinal condition", category: "gastrointestinal", is_hereditary: false, sort_order: 99 },
    { name: "Other endocrine condition", category: "endocrine", is_hereditary: false, sort_order: 99 },
    { name: "Other immune / autoimmune condition", category: "immune", is_hereditary: false, sort_order: 99 },
    { name: "Other behavioral condition", category: "behavioral", is_hereditary: false, sort_order: 99 },
    { name: "Other condition", category: "other", is_hereditary: false, sort_order: 99 },
  ];

  let conditionTypesInserted = 0;
  let conditionTypesSkipped = 0;
  for (const ct of conditionTypeData) {
    const result = await db
      .insert(healthConditionTypes)
      .values({ ...ct, club_id: clubId })
      .onConflictDoNothing()
      .returning();
    if (result.length > 0) conditionTypesInserted++;
    else conditionTypesSkipped++;
  }
  console.log(`Health condition types: ${conditionTypesInserted} created, ${conditionTypesSkipped} already existed`);

  console.log("Seed complete.");
}

async function main() {
  const { DATABASE_URL, CLUB_SLUG } = process.env;
  if (!DATABASE_URL) throw new Error("DATABASE_URL is required");
  if (!CLUB_SLUG) throw new Error("CLUB_SLUG is required (the slug of the club to seed data into)");

  const { db, close } = await createDb(DATABASE_URL);
  try {
    await seedClub(db, CLUB_SLUG);
  } finally {
    await close();
  }
}

if (isEntryPoint(import.meta.url)) {
  main().catch((err) => {
    console.error("Seed failed:", err);
    process.exit(1);
  });
}
