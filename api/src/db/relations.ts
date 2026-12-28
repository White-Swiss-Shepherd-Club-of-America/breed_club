import { relations } from "drizzle-orm";
import {
  clubs,
  contacts,
  members,
  membershipApplications,
  membershipFormFields,
  organizations,
  dogs,
  dogOwnershipTransfers,
  dogMicrochips,
  dogRegistrations,
  healthTestTypes,
  healthTestTypeOrgs,
  dogHealthClearances,
  healthConditions,
  healthConditionTypes,
  litters,
  litterPups,
  healthRatingConfigs,
  healthCertVersions,
  memberInvitations,
  payments,
  votingTiers,
  memberVotingTiers,
  elections,
  voteQuestions,
  voteOptions,
  voteRecords,
  voteParticipation,
  membershipTiers,
  dogAuditLogs,
  litterAds,
  litterAdEvents,
  socialPostLog,
  geneticMarkerLists,
  dogGenotypes,
  geneticMaps,
  geneticMapIndexes,
  dogGeneticResults,
  parentageChecks,
} from "./schema.js";

// ─── Club relations ─────────────────────────────────────────────────────────

export const clubsRelations = relations(clubs, ({ one, many }) => ({
  contacts: many(contacts),
  members: many(members),
  organizations: many(organizations),
  dogs: many(dogs),
  healthTestTypes: many(healthTestTypes),
  healthConditionTypes: many(healthConditionTypes),
  healthRatingConfig: one(healthRatingConfigs, {
    fields: [clubs.id],
    references: [healthRatingConfigs.club_id],
  }),
  healthCertVersions: many(healthCertVersions),
  litters: many(litters),
  litterAds: many(litterAds),
  membershipApplications: many(membershipApplications),
  membershipFormFields: many(membershipFormFields),
  payments: many(payments),
  membershipTiers: many(membershipTiers),
  votingTiers: many(votingTiers),
  elections: many(elections),
  geneticMaps: many(geneticMaps),
}));

// ─── Contact relations ──────────────────────────────────────────────────────

export const contactsRelations = relations(contacts, ({ one, many }) => ({
  club: one(clubs, { fields: [contacts.club_id], references: [clubs.id] }),
  member: one(members, { fields: [contacts.member_id], references: [members.id] }),
  ownedDogs: many(dogs, { relationName: "dogOwner" }),
  bredDogs: many(dogs, { relationName: "dogBreeder" }),
}));

// ─── Member relations ───────────────────────────────────────────────────────

export const membersRelations = relations(members, ({ one }) => ({
  club: one(clubs, { fields: [members.club_id], references: [clubs.id] }),
  contact: one(contacts, { fields: [members.contact_id], references: [contacts.id] }),
  votingTierAssignment: one(memberVotingTiers, {
    fields: [members.id],
    references: [memberVotingTiers.member_id],
  }),
}));

// ─── Membership Application relations ───────────────────────────────────────

export const membershipApplicationsRelations = relations(membershipApplications, ({ one }) => ({
  club: one(clubs, { fields: [membershipApplications.club_id], references: [clubs.id] }),
  reviewer: one(members, {
    fields: [membershipApplications.reviewed_by],
    references: [members.id],
    relationName: "applicationReviewer",
  }),
  member: one(members, {
    fields: [membershipApplications.member_id],
    references: [members.id],
    relationName: "applicationMember",
  }),
}));

// ─── Membership Tier relations ─────────────────────────────────────────────

export const membershipTiersRelations = relations(membershipTiers, ({ one }) => ({
  club: one(clubs, { fields: [membershipTiers.club_id], references: [clubs.id] }),
}));

// ─── Membership Form Field relations ────────────────────────────────────────

export const membershipFormFieldsRelations = relations(membershipFormFields, ({ one }) => ({
  club: one(clubs, { fields: [membershipFormFields.club_id], references: [clubs.id] }),
}));

// ─── Organization relations ─────────────────────────────────────────────────

export const organizationsRelations = relations(organizations, ({ one, many }) => ({
  club: one(clubs, { fields: [organizations.club_id], references: [clubs.id] }),
  testTypeLinks: many(healthTestTypeOrgs),
  dogRegistrations: many(dogRegistrations),
}));

// ─── Dog relations ──────────────────────────────────────────────────────────

export const dogsRelations = relations(dogs, ({ one, many }) => ({
  club: one(clubs, { fields: [dogs.club_id], references: [clubs.id] }),
  owner: one(contacts, {
    fields: [dogs.owner_id],
    references: [contacts.id],
    relationName: "dogOwner",
  }),
  breeder: one(contacts, {
    fields: [dogs.breeder_id],
    references: [contacts.id],
    relationName: "dogBreeder",
  }),
  sire: one(dogs, {
    fields: [dogs.sire_id],
    references: [dogs.id],
    relationName: "dogSire",
  }),
  dam: one(dogs, {
    fields: [dogs.dam_id],
    references: [dogs.id],
    relationName: "dogDam",
  }),
  submitter: one(members, {
    fields: [dogs.submitted_by],
    references: [members.id],
    relationName: "dogSubmitter",
  }),
  approver: one(members, {
    fields: [dogs.approved_by],
    references: [members.id],
    relationName: "dogApprover",
  }),
  registrations: many(dogRegistrations),
  microchips: many(dogMicrochips),
  healthClearances: many(dogHealthClearances),
  healthConditions: many(healthConditions),
  ownershipTransfers: many(dogOwnershipTransfers),
  genotype: one(dogGenotypes, { fields: [dogs.id], references: [dogGenotypes.dog_id] }),
  geneticResult: one(dogGeneticResults, {
    fields: [dogs.id],
    references: [dogGeneticResults.dog_id],
  }),
  parentChecks: many(parentageChecks, { relationName: "parentageDog" }),
  offspringChecks: many(parentageChecks, { relationName: "parentageParent" }),
}));

// ─── Dog Ownership Transfer relations ───────────────────────────────────────

export const dogOwnershipTransfersRelations = relations(dogOwnershipTransfers, ({ one }) => ({
  dog: one(dogs, { fields: [dogOwnershipTransfers.dog_id], references: [dogs.id] }),
  fromOwner: one(contacts, {
    fields: [dogOwnershipTransfers.from_owner_id],
    references: [contacts.id],
    relationName: "transferFromOwner",
  }),
  toOwner: one(contacts, {
    fields: [dogOwnershipTransfers.to_owner_id],
    references: [contacts.id],
    relationName: "transferToOwner",
  }),
  requestedBy: one(members, {
    fields: [dogOwnershipTransfers.requested_by],
    references: [members.id],
    relationName: "transferRequester",
  }),
  approvedBy: one(members, {
    fields: [dogOwnershipTransfers.approved_by],
    references: [members.id],
    relationName: "transferApprover",
  }),
}));

// ─── Dog Registration relations ─────────────────────────────────────────────

export const dogRegistrationsRelations = relations(dogRegistrations, ({ one }) => ({
  dog: one(dogs, { fields: [dogRegistrations.dog_id], references: [dogs.id] }),
  organization: one(organizations, {
    fields: [dogRegistrations.organization_id],
    references: [organizations.id],
  }),
}));

// ─── Dog Microchip relations ───────────────────────────────────────────────

export const dogMicrochipsRelations = relations(dogMicrochips, ({ one }) => ({
  dog: one(dogs, { fields: [dogMicrochips.dog_id], references: [dogs.id] }),
}));

// ─── Health Test Type relations ─────────────────────────────────────────────

export const healthTestTypesRelations = relations(healthTestTypes, ({ one, many }) => ({
  club: one(clubs, { fields: [healthTestTypes.club_id], references: [clubs.id] }),
  orgLinks: many(healthTestTypeOrgs),
  clearances: many(dogHealthClearances),
}));

// ─── Health Test Type ↔ Org join table relations ────────────────────────────

export const healthTestTypeOrgsRelations = relations(healthTestTypeOrgs, ({ one }) => ({
  testType: one(healthTestTypes, {
    fields: [healthTestTypeOrgs.health_test_type_id],
    references: [healthTestTypes.id],
  }),
  organization: one(organizations, {
    fields: [healthTestTypeOrgs.organization_id],
    references: [organizations.id],
  }),
}));

// ─── Dog Health Clearance relations ─────────────────────────────────────────

export const dogHealthClearancesRelations = relations(dogHealthClearances, ({ one }) => ({
  dog: one(dogs, { fields: [dogHealthClearances.dog_id], references: [dogs.id] }),
  healthTestType: one(healthTestTypes, {
    fields: [dogHealthClearances.health_test_type_id],
    references: [healthTestTypes.id],
  }),
  organization: one(organizations, {
    fields: [dogHealthClearances.organization_id],
    references: [organizations.id],
  }),
  submitter: one(members, {
    fields: [dogHealthClearances.submitted_by],
    references: [members.id],
    relationName: "clearanceSubmitter",
  }),
  verifier: one(members, {
    fields: [dogHealthClearances.verified_by],
    references: [members.id],
    relationName: "clearanceVerifier",
  }),
}));

// ─── Health Condition Type relations ─────────────────────────────────────────

export const healthConditionTypesRelations = relations(healthConditionTypes, ({ one, many }) => ({
  club: one(clubs, { fields: [healthConditionTypes.club_id], references: [clubs.id] }),
  conditions: many(healthConditions),
}));

// ─── Health Condition relations ─────────────────────────────────────────────

export const healthConditionsRelations = relations(healthConditions, ({ one }) => ({
  dog: one(dogs, { fields: [healthConditions.dog_id], references: [dogs.id] }),
  conditionType: one(healthConditionTypes, {
    fields: [healthConditions.condition_type_id],
    references: [healthConditionTypes.id],
  }),
  reporter: one(members, {
    fields: [healthConditions.reported_by],
    references: [members.id],
  }),
}));

// ─── Litter relations ───────────────────────────────────────────────────────

export const littersRelations = relations(litters, ({ one, many }) => ({
  club: one(clubs, { fields: [litters.club_id], references: [clubs.id] }),
  sire: one(dogs, {
    fields: [litters.sire_id],
    references: [dogs.id],
    relationName: "litterSire",
  }),
  dam: one(dogs, {
    fields: [litters.dam_id],
    references: [dogs.id],
    relationName: "litterDam",
  }),
  breeder: one(contacts, {
    fields: [litters.breeder_id],
    references: [contacts.id],
  }),
  approver: one(members, {
    fields: [litters.approved_by],
    references: [members.id],
    relationName: "litterApprover",
  }),
  sireApprover: one(members, {
    fields: [litters.sire_approval_by],
    references: [members.id],
    relationName: "litterSireApprover",
  }),
  pups: many(litterPups),
}));

// ─── Litter Pup relations ───────────────────────────────────────────────────

export const litterPupsRelations = relations(litterPups, ({ one }) => ({
  litter: one(litters, { fields: [litterPups.litter_id], references: [litters.id] }),
  dog: one(dogs, { fields: [litterPups.dog_id], references: [dogs.id] }),
  buyer: one(contacts, { fields: [litterPups.buyer_contact_id], references: [contacts.id] }),
}));

// ─── Health Rating Config relations ──────────────────────────────────────────

export const healthRatingConfigsRelations = relations(healthRatingConfigs, ({ one }) => ({
  club: one(clubs, { fields: [healthRatingConfigs.club_id], references: [clubs.id] }),
}));

// ─── Health Cert Version relations ───────────────────────────────────────────

export const healthCertVersionsRelations = relations(healthCertVersions, ({ one }) => ({
  club: one(clubs, { fields: [healthCertVersions.club_id], references: [clubs.id] }),
}));

// ─── Member Invitation relations ─────────────────────────────────────────────

export const memberInvitationsRelations = relations(memberInvitations, ({ one }) => ({
  club: one(clubs, { fields: [memberInvitations.club_id], references: [clubs.id] }),
  invitedBy: one(members, {
    fields: [memberInvitations.invited_by],
    references: [members.id],
    relationName: "invitationSender",
  }),
  application: one(membershipApplications, {
    fields: [memberInvitations.application_id],
    references: [membershipApplications.id],
  }),
  acceptedBy: one(members, {
    fields: [memberInvitations.accepted_by],
    references: [members.id],
    relationName: "invitationAccepter",
  }),
}));

// ─── Payment relations ──────────────────────────────────────────────────────

export const paymentsRelations = relations(payments, ({ one }) => ({
  club: one(clubs, { fields: [payments.club_id], references: [clubs.id] }),
  member: one(members, { fields: [payments.member_id], references: [members.id] }),
}));

// ─── Voting Tier relations ─────────────────────────────────────────────────

export const votingTiersRelations = relations(votingTiers, ({ one, many }) => ({
  club: one(clubs, { fields: [votingTiers.club_id], references: [clubs.id] }),
  membershipTier: one(membershipTiers, { fields: [votingTiers.membership_tier_id], references: [membershipTiers.id] }),
  assignments: many(memberVotingTiers),
}));

// ─── Member Voting Tier relations ──────────────────────────────────────────

export const memberVotingTiersRelations = relations(memberVotingTiers, ({ one }) => ({
  member: one(members, { fields: [memberVotingTiers.member_id], references: [members.id] }),
  votingTier: one(votingTiers, { fields: [memberVotingTiers.voting_tier_id], references: [votingTiers.id] }),
  assignedByMember: one(members, {
    fields: [memberVotingTiers.assigned_by],
    references: [members.id],
    relationName: "votingTierAssigner",
  }),
}));

// ─── Election relations ────────────────────────────────────────────────────

export const electionsRelations = relations(elections, ({ one, many }) => ({
  club: one(clubs, { fields: [elections.club_id], references: [clubs.id] }),
  creator: one(members, {
    fields: [elections.created_by],
    references: [members.id],
    relationName: "electionCreator",
  }),
  questions: many(voteQuestions),
}));

// ─── Vote Question relations ───────────────────────────────────────────────

export const voteQuestionsRelations = relations(voteQuestions, ({ one, many }) => ({
  election: one(elections, { fields: [voteQuestions.election_id], references: [elections.id] }),
  options: many(voteOptions),
  records: many(voteRecords),
  participation: many(voteParticipation),
}));

// ─── Dog Audit Log relations ──────────────────────────────────────────────

export const dogAuditLogsRelations = relations(dogAuditLogs, ({ one }) => ({
  club: one(clubs, { fields: [dogAuditLogs.club_id], references: [clubs.id] }),
  dog: one(dogs, { fields: [dogAuditLogs.dog_id], references: [dogs.id] }),
  member: one(members, {
    fields: [dogAuditLogs.member_id],
    references: [members.id],
    relationName: "auditLogMember",
  }),
}));

// ─── Vote Option relations ─────────────────────────────────────────────────

export const voteOptionsRelations = relations(voteOptions, ({ one, many }) => ({
  question: one(voteQuestions, { fields: [voteOptions.question_id], references: [voteQuestions.id] }),
  records: many(voteRecords),
}));

// ─── Vote Record relations (anonymous — no member relation) ────────────────

export const voteRecordsRelations = relations(voteRecords, ({ one }) => ({
  question: one(voteQuestions, { fields: [voteRecords.question_id], references: [voteQuestions.id] }),
  option: one(voteOptions, { fields: [voteRecords.option_id], references: [voteOptions.id] }),
}));

// ─── Vote Participation relations (no option relation) ─────────────────────

export const voteParticipationRelations = relations(voteParticipation, ({ one }) => ({
  question: one(voteQuestions, { fields: [voteParticipation.question_id], references: [voteQuestions.id] }),
  member: one(members, { fields: [voteParticipation.member_id], references: [members.id] }),
}));

// ─── Litter Ad relations ───────────────────────────────────────────────────

export const litterAdsRelations = relations(litterAds, ({ one, many }) => ({
  club: one(clubs, { fields: [litterAds.club_id], references: [clubs.id] }),
  member: one(members, { fields: [litterAds.member_id], references: [members.id], relationName: "adMember" }),
  approvedBy: one(members, { fields: [litterAds.approved_by], references: [members.id], relationName: "adApprover" }),
  payment: one(payments, { fields: [litterAds.payment_id], references: [payments.id] }),
  events: many(litterAdEvents),
  socialPosts: many(socialPostLog),
}));

// ─── Litter Ad Event relations ─────────────────────────────────────────────

export const litterAdEventsRelations = relations(litterAdEvents, ({ one }) => ({
  ad: one(litterAds, { fields: [litterAdEvents.ad_id], references: [litterAds.id] }),
}));

// ─── Social Post Log relations ─────────────────────────────────────────────

export const socialPostLogRelations = relations(socialPostLog, ({ one }) => ({
  club: one(clubs, { fields: [socialPostLog.club_id], references: [clubs.id] }),
  ad: one(litterAds, { fields: [socialPostLog.ad_id], references: [litterAds.id] }),
}));

// ─── Genetics relations ────────────────────────────────────────────────────

export const dogGenotypesRelations = relations(dogGenotypes, ({ one }) => ({
  dog: one(dogs, { fields: [dogGenotypes.dog_id], references: [dogs.id] }),
  markerList: one(geneticMarkerLists, {
    fields: [dogGenotypes.marker_list_id],
    references: [geneticMarkerLists.id],
    relationName: "genotypeMarkerList",
  }),
  coreList: one(geneticMarkerLists, {
    fields: [dogGenotypes.core_list_id],
    references: [geneticMarkerLists.id],
    relationName: "genotypeCoreList",
  }),
  uploader: one(members, {
    fields: [dogGenotypes.uploaded_by],
    references: [members.id],
    relationName: "genotypeUploader",
  }),
  consenter: one(members, {
    fields: [dogGenotypes.consented_by],
    references: [members.id],
    relationName: "genotypeConsenter",
  }),
}));

export const geneticMapsRelations = relations(geneticMaps, ({ one, many }) => ({
  club: one(clubs, { fields: [geneticMaps.club_id], references: [clubs.id] }),
  indexes: many(geneticMapIndexes),
}));

export const geneticMapIndexesRelations = relations(geneticMapIndexes, ({ one }) => ({
  map: one(geneticMaps, { fields: [geneticMapIndexes.map_id], references: [geneticMaps.id] }),
  markerList: one(geneticMarkerLists, {
    fields: [geneticMapIndexes.marker_list_id],
    references: [geneticMarkerLists.id],
  }),
}));

export const dogGeneticResultsRelations = relations(dogGeneticResults, ({ one }) => ({
  dog: one(dogs, { fields: [dogGeneticResults.dog_id], references: [dogs.id] }),
  map: one(geneticMaps, { fields: [dogGeneticResults.map_id], references: [geneticMaps.id] }),
}));

export const parentageChecksRelations = relations(parentageChecks, ({ one }) => ({
  dog: one(dogs, {
    fields: [parentageChecks.dog_id],
    references: [dogs.id],
    relationName: "parentageDog",
  }),
  parent: one(dogs, {
    fields: [parentageChecks.parent_id],
    references: [dogs.id],
    relationName: "parentageParent",
  }),
  reviewer: one(members, {
    fields: [parentageChecks.reviewed_by],
    references: [members.id],
    relationName: "parentageReviewer",
  }),
}));
