import { PrismaPg } from '@prisma/adapter-pg'
import { Prisma, PrismaClient } from '../../../generated/prisma/client.ts'
import { prisma } from '../../shared/database/prisma.ts'
import type { DbClient } from '../../shared/database/database.types.ts'
import { serializedAdapter } from '../../shared/database/serialized-transactions.ts'

// A9.5 — Prisma access for the two append-only outbox tables. The only writes are the two inserts, made with an explicit
// column list that omits recorded_at (the database's own transaction time) and the mapping columns (NULL by CHECK), and
// only on the separate writer login's connection (D7b, Q21). Reads outside a write run as the ordinary login. The A1
// membership row is only read. Table names are fixed in code; nothing here takes a table, column or role name from input.

const intentSelect = {
  id: true,
  organizationId: true,
  facilityId: true,
  facilityRegulatoryProfileId: true,
  claimId: true,
  submissionId: true,
  intentKind: true,
  routeType: true,
  environment: true,
  profileVersionId: true,
  profileFingerprintSha256: true,
  submissionContract: true,
  payloadSchema: true,
  payloadSha256: true,
  manifestSha256: true,
  packageSealSha256: true,
  releaseEventId: true,
  releaseLastSequence: true,
  correctionLineageDigest: true,
  holdReasonCode: true,
  recordedByUserId: true,
  recordedByMembershipId: true,
  contractVersion: true,
  recordedAt: true,
} as const

export type IntentRecord = NonNullable<Awaited<ReturnType<typeof findIntentById>>>

export async function findIntentById(intentId: string, db: DbClient) {
  return db.claimsExchangeOutboxIntent.findUnique({ where: { id: intentId }, select: intentSelect })
}

// B4 — the one intent of an idempotency key, if any.
export async function findIntentByKey(key: { organizationId: string; submissionId: string; routeType: string; environment: string }, db: DbClient) {
  return db.claimsExchangeOutboxIntent.findUnique({
    where: { organizationId_submissionId_routeType_environment: key },
    select: intentSelect,
  })
}

// A submission's intents in a fixed historical order (database time, then id).
export async function findIntentsOfSubmission(submissionId: string, db: DbClient) {
  return db.claimsExchangeOutboxIntent.findMany({ where: { submissionId }, orderBy: [{ recordedAt: 'asc' }, { id: 'asc' }], select: intentSelect })
}

// The owning organization of an intent (for the route's membership check).
export async function findIntentOwnership(intentId: string, db: DbClient = prisma) {
  return db.claimsExchangeOutboxIntent.findUnique({ where: { id: intentId }, select: { organizationId: true } })
}

// One intent's events in ascending intent-local sequence — never by time or identifier.
export async function findIntentEvents(intentId: string, db: DbClient) {
  return db.claimsExchangeOutboxEvent.findMany({ where: { intentId }, orderBy: { sequence: 'asc' } })
}
export type EventRecord = Awaited<ReturnType<typeof findIntentEvents>>[number]

// The acting user's one membership of the organization (unique per organization and user), or null.
export async function findActorMembership(organizationId: string, userId: string, db: DbClient) {
  return db.organizationMembership.findUnique({ where: { organizationId_userId: { organizationId, userId } }, select: { id: true } })
}

// The transaction timestamp, ISO UTC with milliseconds (as A9.2 and A9.4 read it).
export async function readSnapshotInstant(db: DbClient): Promise<string> {
  const [row] = await db.$queryRaw<{ at: string }[]>(Prisma.sql`SELECT to_char(transaction_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`)
  return row.at
}

// ---- D7b, Q21 — the write boundary --------------------------------------------------------------------------------

// The separate writer login's own client. Its credential (CLAIMS_OUTBOX_DATABASE_URL) is provisioned by the database
// administrator (Q22), read only here, and used only for the A9.5 write transaction. It is created on first use, so a
// process that never writes to the outbox never opens it; without the credential every write fails closed and nothing
// is written. The ordinary application login is never a member of the writer and cannot assume it.
let writerClient: PrismaClient | null = null
export function outboxWriter(): PrismaClient {
  if (writerClient) return writerClient
  const connectionString = process.env.CLAIMS_OUTBOX_DATABASE_URL
  if (!connectionString) throw new Error('CLAIMS_OUTBOX_DATABASE_URL is required for an A9.5 outbox write; nothing was written')
  writerClient = new PrismaClient({ adapter: serializedAdapter(new PrismaPg({ connectionString })) })
  return writerClient
}

export async function disconnectOutboxWriter(): Promise<void> {
  const client = writerClient
  writerClient = null
  if (client) await client.$disconnect()
}

// B1/B2 on the writer's transaction: the Claim or the frozen facility row FOR UPDATE NOWAIT through the migration's
// claims_exchange_outbox_lock_row, because the writer holds no UPDATE privilege. false when the row does not exist; a
// busy row raises 55P03 exactly as the shared lockRowForUpdateNowait does.
export async function lockForWrite(db: DbClient, target: 'claims' | 'facilities', id: string): Promise<boolean> {
  const [row] = await db.$queryRaw<{ found: boolean }[]>(Prisma.sql`SELECT claims_exchange_outbox_lock_row(${target}, ${id}::uuid) AS found`)
  return row?.found === true
}

export type NewIntent = {
  id: string
  organizationId: string
  facilityId: string
  facilityRegulatoryProfileId: string
  claimId: string
  submissionId: string
  intentKind: string
  routeType: string
  environment: string
  profileVersionId: string | null
  profileFingerprintSha256: string | null
  submissionContract: string
  payloadSchema: string
  payloadSha256: string
  manifestSha256: string
  packageSealSha256: string
  releaseEventId: string
  releaseLastSequence: number
  correctionLineageDigest: string
  holdReasonCode: string | null
  recordedByUserId: string
  recordedByMembershipId: string
  contractVersion: string
}

export async function insertIntent(data: NewIntent, db: DbClient): Promise<void> {
  await db.$queryRaw(Prisma.sql`
    INSERT INTO "claims_exchange_outbox_intents" (
      "id", "organization_id", "facility_id", "facility_regulatory_profile_id", "claim_id", "submission_id", "intent_kind",
      "route_type", "environment", "profile_version_id", "profile_fingerprint_sha256", "submission_contract", "payload_schema",
      "payload_sha256", "manifest_sha256", "package_seal_sha256", "release_event_id", "release_last_sequence",
      "correction_lineage_digest", "hold_reason_code", "recorded_by_user_id", "recorded_by_membership_id", "contract_version")
    VALUES (
      ${data.id}::uuid, ${data.organizationId}::uuid, ${data.facilityId}::uuid, ${data.facilityRegulatoryProfileId}::uuid, ${data.claimId}::uuid,
      ${data.submissionId}::uuid, ${data.intentKind}, ${data.routeType}, ${data.environment}, ${data.profileVersionId}::uuid,
      ${data.profileFingerprintSha256}, ${data.submissionContract}, ${data.payloadSchema}, ${data.payloadSha256}, ${data.manifestSha256},
      ${data.packageSealSha256}, ${data.releaseEventId}::uuid, ${data.releaseLastSequence}::int, ${data.correctionLineageDigest},
      ${data.holdReasonCode}, ${data.recordedByUserId}::uuid, ${data.recordedByMembershipId}::uuid, ${data.contractVersion})
    RETURNING "id"::text AS "id"`)
}

export type NewEvent = {
  id: string
  intentId: string
  organizationId: string
  sequence: number
  eventCode: string
  reasonCode: string | null
  priorEventId: string | null
  actorUserId: string
  actorMembershipId: string
  contractVersion: string
}

export async function insertEvent(data: NewEvent, db: DbClient): Promise<void> {
  await db.$queryRaw(Prisma.sql`
    INSERT INTO "claims_exchange_outbox_events" (
      "id", "intent_id", "organization_id", "sequence", "event_code", "reason_code", "prior_event_id", "actor_user_id",
      "actor_membership_id", "contract_version")
    VALUES (
      ${data.id}::uuid, ${data.intentId}::uuid, ${data.organizationId}::uuid, ${data.sequence}::int, ${data.eventCode}, ${data.reasonCode},
      ${data.priorEventId}::uuid, ${data.actorUserId}::uuid, ${data.actorMembershipId}::uuid, ${data.contractVersion})
    RETURNING "id"::text AS "id"`)
}

// D8 — an unknown outcome is reconciled against the exact attempted event, never re-inserted.
export async function findExactEvent(event: NewEvent, db: DbClient) {
  return db.claimsExchangeOutboxEvent.findFirst({
    where: { id: event.id, intentId: event.intentId, sequence: event.sequence, eventCode: event.eventCode, actorUserId: event.actorUserId },
    select: { id: true },
  })
}
