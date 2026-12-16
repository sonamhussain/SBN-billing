import { PrismaPg } from '@prisma/adapter-pg'
import { Prisma, PrismaClient } from '../../../generated/prisma/client.ts'
import { prisma } from '../../shared/database/prisma.ts'
import type { DbClient } from '../../shared/database/database.types.ts'
import { serializedAdapter } from '../../shared/database/serialized-transactions.ts'

// A9.6 — Prisma access for the two append-only transport tables. The only writes are the two inserts, made with an
// explicit column list that omits recorded_at (the database's own transaction time) and the mapping columns (NULL by
// CHECK, change 2.1), and only on the separate writer login's connection (implementation choice 1). Reads outside a
// write run as the ordinary login. The A1 membership row is only read. Table names are fixed in code; nothing here takes
// a table, column or role name from input. No claim bytes are ever written here.

const attemptSelect = {
  id: true,
  organizationId: true,
  facilityId: true,
  outboxIntentId: true,
  claimId: true,
  submissionId: true,
  routeType: true,
  environment: true,
  profileVersionId: true,
  profileFingerprintSha256: true,
  payloadSha256: true,
  manifestSha256: true,
  packageSealSha256: true,
  preparedBytesSha256: true,
  preparedBytesLength: true,
  releaseEventId: true,
  correctionLineageDigest: true,
  crgCodingStatus: true,
  mappingContract: true,
  mappingDigest: true,
  recordedByUserId: true,
  recordedByMembershipId: true,
  contractVersion: true,
  recordedAt: true,
} as const

export type AttemptRecord = NonNullable<Awaited<ReturnType<typeof findAttemptById>>>

export async function findAttemptById(attemptId: string, db: DbClient) {
  return db.claimsExchangeTransportAttempt.findUnique({ where: { id: attemptId }, select: attemptSelect })
}

// D01 — the one attempt of an A9.5 intent, if any (UNIQUE outbox_intent_id).
export async function findAttemptByIntent(outboxIntentId: string, db: DbClient) {
  return db.claimsExchangeTransportAttempt.findUnique({ where: { outboxIntentId }, select: attemptSelect })
}

// The owning organization of an attempt (for the route's membership check).
export async function findAttemptOwnership(attemptId: string, db: DbClient = prisma) {
  return db.claimsExchangeTransportAttempt.findUnique({ where: { id: attemptId }, select: { organizationId: true } })
}

// One attempt's events in ascending attempt-local sequence — never by time or identifier.
export async function findAttemptEvents(attemptId: string, db: DbClient) {
  return db.claimsExchangeTransportEvent.findMany({ where: { attemptId }, orderBy: { sequence: 'asc' } })
}
export type TransportEventRecord = Awaited<ReturnType<typeof findAttemptEvents>>[number]

// The acting user's one membership of the organization (unique per organization and user), or null.
export async function findActorMembership(organizationId: string, userId: string, db: DbClient) {
  return db.organizationMembership.findUnique({ where: { organizationId_userId: { organizationId, userId } }, select: { id: true } })
}

// The transaction timestamp, ISO UTC with milliseconds (as A9.2, A9.4 and A9.5 read it).
export async function readSnapshotInstant(db: DbClient): Promise<string> {
  const [row] = await db.$queryRaw<{ at: string }[]>(Prisma.sql`SELECT to_char(transaction_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`)
  return row.at
}

// ---- implementation choice 1 — the write boundary -----------------------------------------------------------------

// The separate writer login's own client. Its credential (CLAIMS_TRANSPORT_DATABASE_URL) is provisioned by the database
// administrator (provision-claims-transport-writer.ts), read only here, and used only for the A9.6 write transactions.
// It is created on first use, so a process that never records an attempt never opens it; without the credential every
// write fails closed and nothing is written. The ordinary application login is never a member of the writer.
let writerClient: PrismaClient | null = null
export function transportWriter(): PrismaClient {
  if (writerClient) return writerClient
  const connectionString = process.env.CLAIMS_TRANSPORT_DATABASE_URL
  if (!connectionString) throw new Error('CLAIMS_TRANSPORT_DATABASE_URL is required for an A9.6 transport write; nothing was written')
  writerClient = new PrismaClient({ adapter: serializedAdapter(new PrismaPg({ connectionString })) })
  return writerClient
}

export async function disconnectTransportWriter(): Promise<void> {
  const client = writerClient
  writerClient = null
  if (client) await client.$disconnect()
}

// Implementation choice 2 on the writer's transaction: the Claim or the facility row FOR UPDATE NOWAIT through the
// migration's claims_exchange_transport_lock_row, because the writer holds no UPDATE privilege. false when the row does
// not exist; a busy row raises 55P03 exactly as the shared lockRowForUpdateNowait does.
export async function lockForWrite(db: DbClient, target: 'claims' | 'facilities', id: string): Promise<boolean> {
  const [row] = await db.$queryRaw<{ found: boolean }[]>(Prisma.sql`SELECT claims_exchange_transport_lock_row(${target}, ${id}::uuid) AS found`)
  return row?.found === true
}

export type NewAttempt = {
  id: string
  organizationId: string
  facilityId: string
  outboxIntentId: string
  claimId: string
  submissionId: string
  routeType: string
  environment: string
  profileVersionId: string
  profileFingerprintSha256: string
  payloadSha256: string
  manifestSha256: string
  packageSealSha256: string
  preparedBytesSha256: string
  preparedBytesLength: number
  releaseEventId: string
  correctionLineageDigest: string
  crgCodingStatus: string
  recordedByUserId: string
  recordedByMembershipId: string
  contractVersion: string
}

export async function insertAttempt(data: NewAttempt, db: DbClient): Promise<void> {
  await db.$queryRaw(Prisma.sql`
    INSERT INTO "claims_exchange_transport_attempts" (
      "id", "organization_id", "facility_id", "outbox_intent_id", "claim_id", "submission_id", "route_type", "environment",
      "profile_version_id", "profile_fingerprint_sha256", "payload_sha256", "manifest_sha256", "package_seal_sha256",
      "prepared_bytes_sha256", "prepared_bytes_length", "release_event_id", "correction_lineage_digest", "crg_coding_status",
      "recorded_by_user_id", "recorded_by_membership_id", "contract_version")
    VALUES (
      ${data.id}::uuid, ${data.organizationId}::uuid, ${data.facilityId}::uuid, ${data.outboxIntentId}::uuid, ${data.claimId}::uuid,
      ${data.submissionId}::uuid, ${data.routeType}, ${data.environment}, ${data.profileVersionId}::uuid, ${data.profileFingerprintSha256},
      ${data.payloadSha256}, ${data.manifestSha256}, ${data.packageSealSha256}, ${data.preparedBytesSha256}, ${data.preparedBytesLength}::int,
      ${data.releaseEventId}::uuid, ${data.correctionLineageDigest}, ${data.crgCodingStatus}, ${data.recordedByUserId}::uuid,
      ${data.recordedByMembershipId}::uuid, ${data.contractVersion})
    RETURNING "id"::text AS "id"`)
}

export type NewTransportEvent = {
  id: string
  attemptId: string
  organizationId: string
  facilityId: string
  sequence: number
  eventCode: string
  reasonCode: string | null
  priorEventId: string | null
  syntheticFixtureId: string | null
  observedSha256: string | null
  actorUserId: string
  actorMembershipId: string
  contractVersion: string
}

export async function insertTransportEvent(data: NewTransportEvent, db: DbClient): Promise<void> {
  await db.$queryRaw(Prisma.sql`
    INSERT INTO "claims_exchange_transport_events" (
      "id", "attempt_id", "organization_id", "facility_id", "sequence", "event_code", "reason_code", "prior_event_id",
      "synthetic_fixture_id", "observed_sha256", "actor_user_id", "actor_membership_id", "contract_version")
    VALUES (
      ${data.id}::uuid, ${data.attemptId}::uuid, ${data.organizationId}::uuid, ${data.facilityId}::uuid, ${data.sequence}::int,
      ${data.eventCode}, ${data.reasonCode}, ${data.priorEventId}::uuid, ${data.syntheticFixtureId}, ${data.observedSha256},
      ${data.actorUserId}::uuid, ${data.actorMembershipId}::uuid, ${data.contractVersion})
    RETURNING "id"::text AS "id"`)
}

// T088/T089 — an unknown outcome is reconciled against the exact attempted event, never re-inserted.
export async function findExactTransportEvent(event: NewTransportEvent, db: DbClient) {
  return db.claimsExchangeTransportEvent.findFirst({
    where: { id: event.id, attemptId: event.attemptId, sequence: event.sequence, eventCode: event.eventCode, actorUserId: event.actorUserId },
    select: { id: true },
  })
}
