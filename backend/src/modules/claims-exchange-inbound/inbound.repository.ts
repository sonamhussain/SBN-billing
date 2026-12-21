import { PrismaPg } from '@prisma/adapter-pg'
import { Prisma, PrismaClient } from '../../../generated/prisma/client.ts'
import type { DbClient } from '../../shared/database/database.types.ts'
import { serializedAdapter } from '../../shared/database/serialized-transactions.ts'

// A9.7 — Prisma access for the two append-only inbound tables. The only writes are the two inserts, made with an explicit
// column list that omits recorded_at (the database's own transaction time), and only on the separate writer login's
// connection (implementation choice 1). Reads outside a write run as the ordinary login. Table names are fixed in code;
// nothing here takes a table, column or role name from input. Envelope bytes are written, never read back out.

// One envelope and its one normalization, metadata only (never the bytes).
export type EvidenceRow = {
  id: string
  organizationId: string
  facilityId: string
  fixtureSourceId: string
  fixtureMessageId: string
  envelopeSha256: string
  correlation: string
  matchedAttemptId: string | null
  normalizedSignal: string
  signalReason: string | null
  quarantineReason: string | null
  recordedAt: Date
  recordedAtCursor: string // the exact microsecond UTC text, for the page cursor only
}

const EVIDENCE_COLUMNS = Prisma.sql`
  e."id"::text AS "id", e."organization_id"::text AS "organizationId", e."facility_id"::text AS "facilityId",
  e."fixture_source_id" AS "fixtureSourceId", e."fixture_message_id" AS "fixtureMessageId",
  e."envelope_sha256"::text AS "envelopeSha256", n."correlation" AS "correlation",
  n."matched_attempt_id"::text AS "matchedAttemptId", n."normalized_signal" AS "normalizedSignal",
  n."signal_reason" AS "signalReason", n."quarantine_reason" AS "quarantineReason", e."recorded_at" AS "recordedAt",
  to_char(e."recorded_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAtCursor"`

const FROM_PAIR = Prisma.sql`FROM "claims_exchange_inbound_envelopes" e JOIN "claims_exchange_inbound_normalizations" n ON n."envelope_id" = e."id"`

// §07 — the exact business key (organization, source, message id).
export async function findEvidenceByKey(organizationId: string, fixtureSourceId: string, fixtureMessageId: string, db: DbClient): Promise<EvidenceRow | null> {
  const rows = await db.$queryRaw<EvidenceRow[]>(Prisma.sql`
    SELECT ${EVIDENCE_COLUMNS} ${FROM_PAIR}
    WHERE e."organization_id" = ${organizationId}::uuid AND e."fixture_source_id" = ${fixtureSourceId} AND e."fixture_message_id" = ${fixtureMessageId}`)
  return rows[0] ?? null
}

export async function findEvidenceById(envelopeId: string, db: DbClient): Promise<EvidenceRow | null> {
  const rows = await db.$queryRaw<EvidenceRow[]>(Prisma.sql`SELECT ${EVIDENCE_COLUMNS} ${FROM_PAIR} WHERE e."id" = ${envelopeId}::uuid`)
  return rows[0] ?? null
}

type PageWindow = { after: { recordedAt: string; id: string } | null; limit: number }

const afterClause = (after: PageWindow['after']) =>
  after === null ? Prisma.empty : Prisma.sql`AND (e."recorded_at", e."id") > (${after.recordedAt}::timestamptz, ${after.id}::uuid)`

// Q4 — every record of one facility, in (recorded_at, id) order, one bounded page (+1 row to know whether more exist).
export async function listEvidenceForFacility(facilityId: string, page: PageWindow, db: DbClient): Promise<EvidenceRow[]> {
  return db.$queryRaw<EvidenceRow[]>(Prisma.sql`
    SELECT ${EVIDENCE_COLUMNS} ${FROM_PAIR}
    WHERE e."facility_id" = ${facilityId}::uuid ${afterClause(page.after)}
    ORDER BY e."recorded_at", e."id" LIMIT ${page.limit + 1}::int`)
}

// The records BOUND to one attempt, same order and bound. A quarantined record names no attempt and is never listed here.
export async function listEvidenceForAttempt(attemptId: string, page: PageWindow, db: DbClient): Promise<EvidenceRow[]> {
  return db.$queryRaw<EvidenceRow[]>(Prisma.sql`
    SELECT ${EVIDENCE_COLUMNS} ${FROM_PAIR}
    WHERE n."matched_attempt_id" = ${attemptId}::uuid ${afterClause(page.after)}
    ORDER BY e."recorded_at", e."id" LIMIT ${page.limit + 1}::int`)
}

// The trusted scope: the facility belongs to the organization, and the actor's own membership of that organization.
export async function facilityOrganizationOf(facilityId: string, db: DbClient): Promise<string | null> {
  const facility = await db.facility.findUnique({ where: { id: facilityId }, select: { organizationId: true } })
  return facility?.organizationId ?? null
}

export async function isOwnMembership(membershipId: string, organizationId: string, userId: string, db: DbClient): Promise<boolean> {
  const membership = await db.organizationMembership.findUnique({ where: { id: membershipId }, select: { organizationId: true, userId: true } })
  return membership !== null && membership.organizationId === organizationId && membership.userId === userId
}

export type NewEnvelope = {
  id: string
  organizationId: string
  facilityId: string
  fixtureSourceId: string
  fixtureMessageId: string
  fixtureManifestSha256: string
  contentEncoding: string
  envelopeBytes: Uint8Array
  envelopeSha256: string
  formatLiteral: string
  sourceAuthority: string
  recordedByUserId: string
  recordedByMembershipId: string
  contractVersion: string
}

export async function insertEnvelope(data: NewEnvelope, db: DbClient): Promise<{ recordedAt: Date; recordedAtCursor: string }> {
  const [row] = await db.$queryRaw<{ recordedAt: Date; recordedAtCursor: string }[]>(Prisma.sql`
    INSERT INTO "claims_exchange_inbound_envelopes" (
      "id", "organization_id", "facility_id", "fixture_source_id", "fixture_message_id", "fixture_manifest_sha256",
      "content_encoding", "envelope_bytes", "envelope_sha256", "format_literal", "source_authority",
      "recorded_by_user_id", "recorded_by_membership_id", "contract_version")
    VALUES (
      ${data.id}::uuid, ${data.organizationId}::uuid, ${data.facilityId}::uuid, ${data.fixtureSourceId}, ${data.fixtureMessageId},
      ${data.fixtureManifestSha256}, ${data.contentEncoding}, ${Buffer.from(data.envelopeBytes)}, ${data.envelopeSha256},
      ${data.formatLiteral}, ${data.sourceAuthority}, ${data.recordedByUserId}::uuid, ${data.recordedByMembershipId}::uuid,
      ${data.contractVersion})
    RETURNING "recorded_at" AS "recordedAt", to_char("recorded_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAtCursor"`)
  return row
}

export type NewNormalization = {
  id: string
  envelopeId: string
  organizationId: string
  facilityId: string
  matchedAttemptId: string | null
  correlation: string
  quarantineReason: string | null
  normalizedSignal: string
  signalReason: string | null
  sourceSignalCode: string | null
  rawEnvelopeSha256: string
  normalizerContract: string
}

export async function insertNormalization(data: NewNormalization, db: DbClient): Promise<void> {
  await db.$queryRaw(Prisma.sql`
    INSERT INTO "claims_exchange_inbound_normalizations" (
      "id", "envelope_id", "organization_id", "facility_id", "matched_attempt_id", "correlation", "quarantine_reason",
      "normalized_signal", "signal_reason", "source_signal_code", "raw_envelope_sha256", "normalizer_contract")
    VALUES (
      ${data.id}::uuid, ${data.envelopeId}::uuid, ${data.organizationId}::uuid, ${data.facilityId}::uuid, ${data.matchedAttemptId}::uuid,
      ${data.correlation}, ${data.quarantineReason}, ${data.normalizedSignal}, ${data.signalReason}, ${data.sourceSignalCode},
      ${data.rawEnvelopeSha256}, ${data.normalizerContract})
    RETURNING "id"::text AS "id"`)
}

// ---- implementation choice 1 — the write boundary -----------------------------------------------------------------

// The separate writer login's own client. Its credential (CLAIMS_INBOUND_DATABASE_URL) is provisioned by the database
// administrator (provision-claims-inbound-writer.ts), read only here, and used only for the A9.7 ingestion transaction.
// It is created on first use; without the credential every ingestion fails closed and nothing is written.
let writerClient: PrismaClient | null = null
export function inboundWriter(): PrismaClient {
  if (writerClient) return writerClient
  const connectionString = process.env.CLAIMS_INBOUND_DATABASE_URL
  if (!connectionString) throw new Error('CLAIMS_INBOUND_DATABASE_URL is required for an A9.7 inbound write; nothing was written')
  writerClient = new PrismaClient({ adapter: serializedAdapter(new PrismaPg({ connectionString })) })
  return writerClient
}

export async function disconnectInboundWriter(): Promise<void> {
  const client = writerClient
  writerClient = null
  if (client) await client.$disconnect()
}
