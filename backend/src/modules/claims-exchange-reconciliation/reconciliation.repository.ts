import { PrismaPg } from '@prisma/adapter-pg'
import { Prisma, PrismaClient } from '../../../generated/prisma/client.ts'
import type { DbClient } from '../../shared/database/database.types.ts'
import { serializedAdapter } from '../../shared/database/serialized-transactions.ts'
import type { QueuePage } from './reconciliation.types.ts'

// A9.8 — Prisma access for the two append-only reconciliation tables. The only writes are the two inserts, made with an
// explicit column list that omits the database's own transaction times, and only on the separate writer login's
// connection (C3). Reads outside a write run as the ordinary login. Table names are fixed in code; nothing here takes a
// table, column or role name from input. No A9.5, A9.6 or A9.7 table is named here: their facts come only from their own
// readers.

const caseSelect = {
  id: true,
  contractVersion: true,
  organizationId: true,
  facilityId: true,
  attemptId: true,
  outboxIntentId: true,
  claimId: true,
  submissionId: true,
  routeType: true,
  environment: true,
  openedByMembershipId: true,
  openedAt: true,
} as const

export async function findCaseById(caseId: string, db: DbClient) {
  return db.claimsExchangeReconciliationCase.findUnique({ where: { id: caseId }, select: caseSelect })
}
export type CaseRecord = NonNullable<Awaited<ReturnType<typeof findCaseById>>>

// D01 — the one case of an A9.6 attempt, if any (UNIQUE attempt_id).
export async function findCaseByAttempt(attemptId: string, db: DbClient): Promise<CaseRecord | null> {
  return db.claimsExchangeReconciliationCase.findUnique({ where: { attemptId }, select: caseSelect })
}

// One case's events in ascending case-local sequence — never by time or identifier.
export async function findCaseEvents(caseId: string, db: DbClient) {
  return db.claimsExchangeReconciliationEvent.findMany({ where: { caseId }, orderBy: { sequence: 'asc' } })
}
export type CaseEventRecord = Awaited<ReturnType<typeof findCaseEvents>>[number]

export async function findEventsOfCases(caseIds: string[], db: DbClient): Promise<CaseEventRecord[]> {
  return db.claimsExchangeReconciliationEvent.findMany({ where: { caseId: { in: caseIds } }, orderBy: [{ caseId: 'asc' }, { sequence: 'asc' }] })
}

// T105 — one bounded page of a facility's cases in the fixed order (opened_at, id), with one row more than asked to
// know whether another page exists.
export type QueueRow = { id: string; organizationId: string; attemptId: string; outboxIntentId: string; openedAt: Date; openedAtCursor: string }
export async function listCasesOfFacility(facilityId: string, page: QueuePage, db: DbClient): Promise<QueueRow[]> {
  const after = page.after === null ? Prisma.empty : Prisma.sql`AND (c."opened_at", c."id") > (${page.after.openedAt}::timestamptz, ${page.after.id}::uuid)`
  return db.$queryRaw<QueueRow[]>(Prisma.sql`
    SELECT c."id"::text AS "id", c."organization_id"::text AS "organizationId", c."attempt_id"::text AS "attemptId",
           c."outbox_intent_id"::text AS "outboxIntentId", c."opened_at" AS "openedAt",
           to_char(c."opened_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "openedAtCursor"
    FROM "claims_exchange_reconciliation_cases" c
    WHERE c."facility_id" = ${facilityId}::uuid ${after}
    ORDER BY c."opened_at", c."id" LIMIT ${page.limit + 1}::int`)
}

// The acting user's one membership of the organization (unique per organization and user), or null. Read on the ordinary
// login: the writer holds no privilege on it, and the SQL guards judge the membership again inside the write.
export async function findActorMembership(organizationId: string, userId: string, db: DbClient) {
  return db.organizationMembership.findUnique({ where: { organizationId_userId: { organizationId, userId } }, select: { id: true } })
}

// The transaction timestamp, ISO UTC with milliseconds (as A9.2 and A9.4–A9.6 read it).
export async function readSnapshotInstant(db: DbClient): Promise<string> {
  const [row] = await db.$queryRaw<{ at: string }[]>(Prisma.sql`SELECT to_char(transaction_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`)
  return row.at
}

// ---- C3 — the write boundary ---------------------------------------------------------------------------------------

// The separate writer login's own client. Its credential (CLAIMS_RECONCILIATION_DATABASE_URL) is provisioned by the
// database administrator (provision-claims-reconciliation-writer.ts), read only here, and used only for the A9.8 write
// transactions. It is created on first use; without the credential every write fails closed and nothing is written.
let writerClient: PrismaClient | null = null
export function reconciliationWriter(): PrismaClient {
  if (writerClient) return writerClient
  const connectionString = process.env.CLAIMS_RECONCILIATION_DATABASE_URL
  if (!connectionString) throw new Error('CLAIMS_RECONCILIATION_DATABASE_URL is required for an A9.8 reconciliation write; nothing was written')
  writerClient = new PrismaClient({ adapter: serializedAdapter(new PrismaPg({ connectionString })) })
  return writerClient
}

export async function disconnectReconciliationWriter(): Promise<void> {
  const client = writerClient
  writerClient = null
  if (client) await client.$disconnect()
}

// D08 on the writer's transaction: the Claim, facility or case row FOR UPDATE NOWAIT through the migration's
// claims_exchange_reconciliation_lock_row, because the writer holds no UPDATE privilege. false when the row does not
// exist; a busy row raises 55P03.
export async function lockForWrite(db: DbClient, target: 'claims' | 'facilities' | 'cases', id: string): Promise<boolean> {
  const [row] = await db.$queryRaw<{ found: boolean }[]>(Prisma.sql`SELECT claims_exchange_reconciliation_lock_row(${target}, ${id}::uuid) AS found`)
  return row?.found === true
}

export type NewCase = Omit<CaseRecord, 'openedAt'>
export async function insertCase(data: NewCase, db: DbClient): Promise<void> {
  await db.$queryRaw(Prisma.sql`
    INSERT INTO "claims_exchange_reconciliation_cases" (
      "id", "contract_version", "organization_id", "facility_id", "attempt_id", "outbox_intent_id", "claim_id",
      "submission_id", "route_type", "environment", "opened_by_membership_id")
    VALUES (
      ${data.id}::uuid, ${data.contractVersion}, ${data.organizationId}::uuid, ${data.facilityId}::uuid, ${data.attemptId}::uuid,
      ${data.outboxIntentId}::uuid, ${data.claimId}::uuid, ${data.submissionId}::uuid, ${data.routeType}, ${data.environment},
      ${data.openedByMembershipId}::uuid)
    RETURNING "id"::text AS "id"`)
}

export type NewCaseEvent = Omit<CaseEventRecord, 'recordedAt'>
export async function insertCaseEvent(data: NewCaseEvent, db: DbClient): Promise<void> {
  await db.$queryRaw(Prisma.sql`
    INSERT INTO "claims_exchange_reconciliation_events" (
      "id", "case_id", "organization_id", "sequence", "prior_event_id", "event_code", "reason_code", "source_snapshot_sha256",
      "source_attempt_event_id", "source_attempt_sequence", "bound_signal_count", "unmapped_bound_count", "actor_user_id",
      "actor_membership_id", "contract_version")
    VALUES (
      ${data.id}::uuid, ${data.caseId}::uuid, ${data.organizationId}::uuid, ${data.sequence}::int, ${data.priorEventId}::uuid,
      ${data.eventCode}, ${data.reasonCode}, ${data.sourceSnapshotSha256}, ${data.sourceAttemptEventId}::uuid,
      ${data.sourceAttemptSequence}::int, ${data.boundSignalCount}::int, ${data.unmappedBoundCount}::int, ${data.actorUserId}::uuid,
      ${data.actorMembershipId}::uuid, ${data.contractVersion})
    RETURNING "id"::text AS "id"`)
}

// T094/T095 — an unknown commit is reconciled against the exact attempted event, never re-inserted.
export async function findExactCaseEvent(event: NewCaseEvent, db: DbClient) {
  return db.claimsExchangeReconciliationEvent.findFirst({
    where: { id: event.id, caseId: event.caseId, sequence: event.sequence, eventCode: event.eventCode, actorUserId: event.actorUserId },
    select: { id: true },
  })
}
