import { Prisma } from '../../../generated/prisma/client.ts'
import type { DbClient } from '../../shared/database/database.types.ts'
import type { EventFacts, ScopeKey, VersionFacts } from './claims-exchange-profile.types.ts'

// A9.1 — Prisma access for claims-exchange profiles. The only writes are the two append-only inserts (versions and
// events), which the database refuses to update, delete or truncate. The A1 membership, role-grant and A2 regulatory
// profile rows are only read, and locked FOR SHARE inside a write so that a change committed after the writer's snapshot
// raises a serialization failure instead of being missed (§11.2). No A1 or A2 row is ever written here. Table names are
// fixed in code; nothing here takes a table or column name from input.

// §3.2 — the evaluation date: the transaction's UTC date, as YYYY-MM-DD.
export async function readEvaluationDate(db: DbClient): Promise<string> {
  const [row] = await db.$queryRaw<{ on_date: string }[]>(Prisma.sql`SELECT to_char((transaction_timestamp() AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS on_date`)
  return row.on_date
}

export async function findFacility(facilityId: string, db: DbClient) {
  return db.facility.findUnique({ where: { id: facilityId }, select: { id: true, organizationId: true } })
}

// The authenticated user's one membership of the organization (unique per organization and user), or null.
export async function findActorMembership(organizationId: string, userId: string, db: DbClient) {
  return db.organizationMembership.findUnique({ where: { organizationId_userId: { organizationId, userId } }, select: { id: true, organizationId: true, userId: true } })
}

export async function findMembership(membershipId: string, db: DbClient) {
  return db.organizationMembership.findUnique({ where: { id: membershipId }, select: { id: true, organizationId: true, userId: true } })
}

// §11.2 steps 2–3 — the membership_roles and role_permissions rows through which a membership holds a permission,
// locked FOR SHARE. Returns how many granting paths exist (0 = the permission is not held now).
export async function lockGrantingRows(membershipId: string, permissionCode: string, db: DbClient): Promise<number> {
  const rows = await db.$queryRaw<{ role_id: string }[]>(Prisma.sql`
    SELECT mr."role_id"::text AS "role_id"
    FROM "membership_roles" mr
    JOIN "role_permissions" rp ON rp."role_id" = mr."role_id"
    JOIN "permissions" p ON p."id" = rp."permission_id"
    WHERE mr."membership_id" = ${membershipId}::uuid AND p."code" = ${permissionCode}
    FOR SHARE OF mr, rp`)
  return rows.length
}

// The same question without a lock, for read-time usability (§8).
export async function grantsPermission(membershipId: string, permissionCode: string, db: DbClient): Promise<boolean> {
  const rows = await db.$queryRaw<{ found: number }[]>(Prisma.sql`
    SELECT 1 AS "found"
    FROM "membership_roles" mr
    JOIN "role_permissions" rp ON rp."role_id" = mr."role_id"
    JOIN "permissions" p ON p."id" = rp."permission_id"
    WHERE mr."membership_id" = ${membershipId}::uuid AND p."code" = ${permissionCode}
    LIMIT 1`)
  return rows.length > 0
}

export type RegulatoryProfileRow = {
  id: string
  facilityId: string
  status: string
  effectiveFrom: string
  effectiveTo: string | null
  jurisdictionCode: string
  regulatoryAuthorityCode: string
}

const profileColumns = Prisma.sql`
  p."id"::text AS "id", p."facility_id"::text AS "facilityId", p."status" AS "status",
  to_char(p."effective_from", 'YYYY-MM-DD') AS "effectiveFrom", to_char(p."effective_to", 'YYYY-MM-DD') AS "effectiveTo",
  p."jurisdiction_code" AS "jurisdictionCode", p."regulatory_authority_code" AS "regulatoryAuthorityCode"`

// §11.2 step 4 — every regulatory profile of the facility, locked FOR SHARE. Ordered by id only so the lock order is
// deterministic; the order is never a selection rule.
export async function lockFacilityProfiles(facilityId: string, db: DbClient): Promise<RegulatoryProfileRow[]> {
  return db.$queryRaw<RegulatoryProfileRow[]>(Prisma.sql`SELECT ${profileColumns} FROM "facility_regulatory_profiles" p WHERE p."facility_id" = ${facilityId}::uuid ORDER BY p."id" FOR SHARE`)
}

// The same rows without a lock, for reads.
export async function findFacilityProfiles(facilityId: string, db: DbClient): Promise<RegulatoryProfileRow[]> {
  return db.$queryRaw<RegulatoryProfileRow[]>(Prisma.sql`SELECT ${profileColumns} FROM "facility_regulatory_profiles" p WHERE p."facility_id" = ${facilityId}::uuid ORDER BY p."id"`)
}

export async function findRegulatoryProfile(profileId: string, db: DbClient): Promise<RegulatoryProfileRow | null> {
  const rows = await db.$queryRaw<RegulatoryProfileRow[]>(Prisma.sql`SELECT ${profileColumns} FROM "facility_regulatory_profiles" p WHERE p."id" = ${profileId}::uuid`)
  return rows[0] ?? null
}

export type VersionRecord = VersionFacts & {
  facilityRegulatoryProfileId: string
  endpointProfileReference: string
  credentialOwnerMembershipId: string
  hasCredentialReference: boolean
  hasCertificateReference: boolean
  onboardingEvidenceReference: string
  evidenceIssuer: string
  evidenceRetrievedOn: string
  evidenceChecksumSha256: string | null
  evidenceValidUntil: string | null
  configurationFingerprintSha256: string
  recordedAt: Date
}

// The credential and certificate reference values never leave the database through this read: only their presence.
const versionColumns = Prisma.sql`
  v."id"::text AS "id", v."organization_id"::text AS "organizationId", v."facility_id"::text AS "facilityId",
  v."facility_regulatory_profile_id"::text AS "facilityRegulatoryProfileId", v."route_type" AS "routeType", v."environment" AS "environment",
  v."endpoint_profile_reference" AS "endpointProfileReference", v."credential_owner_membership_id"::text AS "credentialOwnerMembershipId",
  (v."credential_secret_reference" IS NOT NULL) AS "hasCredentialReference", (v."certificate_secret_reference" IS NOT NULL) AS "hasCertificateReference",
  v."onboarding_evidence_reference" AS "onboardingEvidenceReference", v."evidence_issuer" AS "evidenceIssuer",
  to_char(v."evidence_retrieved_on", 'YYYY-MM-DD') AS "evidenceRetrievedOn", v."evidence_checksum_sha256" AS "evidenceChecksumSha256",
  to_char(v."evidence_valid_until", 'YYYY-MM-DD') AS "evidenceValidUntil", v."supersedes_version_id"::text AS "supersedesVersionId",
  v."recorded_by_user_id"::text AS "recordedByUserId", v."recorded_by_membership_id"::text AS "recordedByMembershipId",
  v."contract_version" AS "contractVersion", v."configuration_fingerprint_sha256" AS "configurationFingerprintSha256", v."recorded_at" AS "recordedAt"`

export async function findVersion(versionId: string, db: DbClient): Promise<VersionRecord | null> {
  const rows = await db.$queryRaw<VersionRecord[]>(Prisma.sql`SELECT ${versionColumns} FROM "claims_exchange_profile_versions" v WHERE v."id" = ${versionId}::uuid`)
  return rows[0] ?? null
}

export async function findScopeVersions(scope: ScopeKey, db: DbClient): Promise<VersionRecord[]> {
  return db.$queryRaw<VersionRecord[]>(Prisma.sql`
    SELECT ${versionColumns} FROM "claims_exchange_profile_versions" v
    WHERE v."organization_id" = ${scope.organizationId}::uuid AND v."facility_id" = ${scope.facilityId}::uuid AND v."route_type" = ${scope.routeType} AND v."environment" = ${scope.environment}
    ORDER BY v."id"`)
}

export type EventRecord = EventFacts & { recordedAt: Date }

// The scope's events, and any event attached to one of the scope's versions (so a divergent copy is seen and refused by
// the reducer, never silently skipped). Ordered by the server-owned sequence.
export async function findScopeEvents(scope: ScopeKey, versionIds: string[], db: DbClient): Promise<EventRecord[]> {
  return db.$queryRaw<EventRecord[]>(Prisma.sql`
    SELECT e."id"::text AS "id", e."profile_version_id"::text AS "profileVersionId", e."organization_id"::text AS "organizationId",
      e."facility_id"::text AS "facilityId", e."route_type" AS "routeType", e."environment" AS "environment", e."sequence" AS "sequence",
      e."event_code" AS "eventCode", e."prior_event_id"::text AS "priorEventId", e."decision_code" AS "decisionCode", e."reason_code" AS "reasonCode",
      e."actor_user_id"::text AS "actorUserId", e."actor_membership_id"::text AS "actorMembershipId", e."contract_version" AS "contractVersion",
      e."recorded_at" AS "recordedAt"
    FROM "claims_exchange_profile_events" e
    WHERE (e."organization_id" = ${scope.organizationId}::uuid AND e."facility_id" = ${scope.facilityId}::uuid AND e."route_type" = ${scope.routeType} AND e."environment" = ${scope.environment})
       OR e."profile_version_id" = ANY(${versionIds}::uuid[])
    ORDER BY e."sequence", e."id"`)
}

export type NewVersion = {
  id: string
  organizationId: string
  facilityId: string
  facilityRegulatoryProfileId: string
  routeType: string
  environment: string
  endpointProfileReference: string
  credentialOwnerMembershipId: string
  credentialSecretReference: string | null
  certificateSecretReference: string | null
  onboardingEvidenceReference: string
  evidenceIssuer: string
  evidenceRetrievedOn: string
  evidenceChecksumSha256: string | null
  evidenceValidUntil: string | null
  supersedesVersionId: string | null
  recordedByUserId: string
  recordedByMembershipId: string
  contractVersion: string
  configurationFingerprintSha256: string
}

// Written with an explicit column list that omits recorded_at, so the database's own transaction time owns it (the
// insert guard refuses any other).
export async function insertVersion(data: NewVersion, db: DbClient): Promise<void> {
  await db.$executeRaw(Prisma.sql`
    INSERT INTO "claims_exchange_profile_versions" ("id", "organization_id", "facility_id", "facility_regulatory_profile_id", "route_type", "environment",
      "endpoint_profile_reference", "credential_owner_membership_id", "credential_secret_reference", "certificate_secret_reference",
      "onboarding_evidence_reference", "evidence_issuer", "evidence_retrieved_on", "evidence_checksum_sha256", "evidence_valid_until",
      "supersedes_version_id", "recorded_by_user_id", "recorded_by_membership_id", "contract_version", "configuration_fingerprint_sha256")
    VALUES (${data.id}::uuid, ${data.organizationId}::uuid, ${data.facilityId}::uuid, ${data.facilityRegulatoryProfileId}::uuid, ${data.routeType}, ${data.environment},
      ${data.endpointProfileReference}, ${data.credentialOwnerMembershipId}::uuid, ${data.credentialSecretReference}, ${data.certificateSecretReference},
      ${data.onboardingEvidenceReference}, ${data.evidenceIssuer}, ${data.evidenceRetrievedOn}::date, ${data.evidenceChecksumSha256}, ${data.evidenceValidUntil}::date,
      ${data.supersedesVersionId}::uuid, ${data.recordedByUserId}::uuid, ${data.recordedByMembershipId}::uuid, ${data.contractVersion}, ${data.configurationFingerprintSha256})`)
}

export type NewEvent = Omit<EventFacts, never>

export async function insertEvent(data: NewEvent, db: DbClient): Promise<void> {
  await db.$executeRaw(Prisma.sql`
    INSERT INTO "claims_exchange_profile_events" ("id", "profile_version_id", "organization_id", "facility_id", "route_type", "environment", "sequence",
      "event_code", "prior_event_id", "decision_code", "reason_code", "actor_user_id", "actor_membership_id", "contract_version")
    VALUES (${data.id}::uuid, ${data.profileVersionId}::uuid, ${data.organizationId}::uuid, ${data.facilityId}::uuid, ${data.routeType}, ${data.environment}, ${data.sequence},
      ${data.eventCode}, ${data.priorEventId}::uuid, ${data.decisionCode}, ${data.reasonCode}, ${data.actorUserId}::uuid, ${data.actorMembershipId}::uuid, ${data.contractVersion})`)
}

// Reconciliation of an unknown commit outcome: the exact event (id, version, sequence, code and actor), or null.
export async function findExactEvent(event: { id: string; profileVersionId: string; sequence: number; eventCode: string; actorUserId: string }, db: DbClient) {
  return db.claimsExchangeProfileEvent.findFirst({
    where: { id: event.id, profileVersionId: event.profileVersionId, sequence: event.sequence, eventCode: event.eventCode, actorUserId: event.actorUserId },
    select: { id: true },
  })
}
