import { PrismaPg } from '@prisma/adapter-pg'
import { Prisma, PrismaClient } from '../../../generated/prisma/client.ts'
import type { DbClient } from '../../shared/database/database.types.ts'
import { serializedAdapter } from '../../shared/database/serialized-transactions.ts'
import type { FrozenIdentity, InventoryPage } from './remittance.types.ts'

// A9.9 — Prisma access for the two append-only remittance evidence tables. The only writes are the two inserts, made with an
// explicit column list that omits the database's own transaction times, and only on the separate writer login's connection
// (C2). Reads outside a write run as the ordinary login. Nothing here takes a table, column or role name from input, and no
// owner table is named: their facts come only from their own readers.

const envelopeSelect = {
  id: true,
  organizationId: true,
  facilityId: true,
  sourceId: true,
  sourceMessageId: true,
  submissionId: true,
  attemptId: true,
  fixtureContract: true,
  sourceKind: true,
  sourceSha256: true,
  manifestSha256: true,
  sourceByteLength: true,
  itemCount: true,
  actorUserId: true,
  actorMembershipId: true,
  recordedAt: true,
  interpretations: {
    select: { id: true, organizationId: true, contractVersion: true, bindingStatus: true, reasonCode: true, sourceCheckpointSha256: true, handoffReference: true, recordedAt: true },
  },
} as const

export async function findEnvelopeById(envelopeId: string, db: DbClient) {
  return db.claimsExchangeRemittanceEnvelope.findUnique({ where: { id: envelopeId }, select: envelopeSelect })
}
export type EnvelopeRecord = NonNullable<Awaited<ReturnType<typeof findEnvelopeById>>>

// D02 — the one envelope of an exact (organization, source, message), if any. The comparison is case-sensitive.
export type MessageKey = { organizationId: string; sourceId: string; sourceMessageId: string }
export async function findEnvelopeByMessage(key: MessageKey, db: DbClient): Promise<EnvelopeRecord | null> {
  return db.claimsExchangeRemittanceEnvelope.findUnique({ where: { organizationId_sourceId_sourceMessageId: key }, select: envelopeSelect })
}

export async function findEnvelopeOwnership(envelopeId: string, db: DbClient) {
  return db.claimsExchangeRemittanceEnvelope.findUnique({ where: { id: envelopeId }, select: { organizationId: true } })
}

// T103 — one bounded page of a submission's envelopes in the fixed order (recorded_at, id), with one row more than asked
// to know whether another page exists. The cursor carries the database's own microsecond text.
export async function listEnvelopesOfSubmission(submissionId: string, page: InventoryPage, db: DbClient): Promise<{ record: EnvelopeRecord; recordedAtCursor: string }[]> {
  const after = page.after === null ? Prisma.empty : Prisma.sql`AND (e."recorded_at", e."id") > (${page.after.recordedAt}::timestamptz, ${page.after.id}::uuid)`
  const keys = await db.$queryRaw<{ id: string; cursor: string }[]>(Prisma.sql`
    SELECT e."id"::text AS "id", to_char(e."recorded_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursor"
    FROM "claims_exchange_remittance_envelopes" e
    WHERE e."submission_id" = ${submissionId}::uuid ${after}
    ORDER BY e."recorded_at", e."id" LIMIT ${page.limit + 1}::int`)
  const records = await db.claimsExchangeRemittanceEnvelope.findMany({ where: { id: { in: keys.map((key) => key.id) } }, select: envelopeSelect })
  const byId = new Map(records.map((record) => [record.id, record]))
  return keys.flatMap((key) => {
    const record = byId.get(key.id)
    return record ? [{ record, recordedAtCursor: key.cursor }] : []
  })
}

// The acting user's one membership of the organization, or null. Read on the ordinary login: the writer holds no privilege
// on it, and the SQL guard judges the membership and its grant again inside the write.
export async function findActorMembership(organizationId: string, userId: string, db: DbClient) {
  return db.organizationMembership.findUnique({ where: { organizationId_userId: { organizationId, userId } }, select: { id: true } })
}

// ---- C2 — the write boundary ---------------------------------------------------------------------------------------

// The separate writer login's own client. Its credential (CLAIMS_REMITTANCE_DATABASE_URL) is provisioned by the database
// administrator (provision-claims-remittance-writer.ts), read only here, and used only for the A9.9 write transaction. It
// is created on first use; without the credential every write fails closed and nothing is written.
let writerClient: PrismaClient | null = null
export function remittanceWriter(): PrismaClient {
  if (writerClient) return writerClient
  const connectionString = process.env.CLAIMS_REMITTANCE_DATABASE_URL
  if (!connectionString) throw new Error('CLAIMS_REMITTANCE_DATABASE_URL is required for an A9.9 evidence write; nothing was written')
  writerClient = new PrismaClient({ adapter: serializedAdapter(new PrismaPg({ connectionString })) })
  return writerClient
}

export async function disconnectRemittanceWriter(): Promise<void> {
  const client = writerClient
  writerClient = null
  if (client) await client.$disconnect()
}

// The Claim or facility row FOR UPDATE NOWAIT through the migration's own function, because the writer holds no UPDATE
// privilege. false when the row does not exist; a busy row raises 55P03.
export async function lockForWrite(db: DbClient, target: 'claims' | 'facilities', id: string): Promise<boolean> {
  const [row] = await db.$queryRaw<{ found: boolean }[]>(Prisma.sql`SELECT claims_exchange_remittance_lock_row(${target}, ${id}::uuid) AS found`)
  return row?.found === true
}

// C1 — whether the freeze has exactly the pre-read identity in THIS transaction's snapshot. The answer is one boolean: the
// writer can read neither the freeze nor the reason of a mismatch.
export async function freezeMatches(frozen: FrozenIdentity, db: DbClient): Promise<boolean> {
  const [row] = await db.$queryRaw<{ same: boolean }[]>(Prisma.sql`
    SELECT claims_exchange_remittance_freeze_matches(
      ${frozen.submissionId}::uuid, ${frozen.claimId}::uuid, ${frozen.organizationId}::uuid, ${frozen.facilityId}::uuid,
      ${frozen.payloadSha256}::text, ${frozen.manifestSha256}::text, ${frozen.packageSealSha256}::text,
      ${frozen.submissionContractVersion}::text, ${frozen.payloadSchemaVersion}::text) AS same`)
  return row?.same === true
}

export type NewEnvelope = Omit<EnvelopeRecord, 'recordedAt' | 'interpretations'>
export async function insertEnvelope(data: NewEnvelope, db: DbClient): Promise<void> {
  await db.$queryRaw(Prisma.sql`
    INSERT INTO "claims_exchange_remittance_envelopes" (
      "id", "organization_id", "facility_id", "source_id", "source_message_id", "submission_id", "attempt_id",
      "fixture_contract", "source_kind", "source_sha256", "manifest_sha256", "source_byte_length", "item_count",
      "actor_user_id", "actor_membership_id")
    VALUES (
      ${data.id}::uuid, ${data.organizationId}::uuid, ${data.facilityId}::uuid, ${data.sourceId}, ${data.sourceMessageId},
      ${data.submissionId}::uuid, ${data.attemptId}::uuid, ${data.fixtureContract}, ${data.sourceKind}, ${data.sourceSha256},
      ${data.manifestSha256}, ${data.sourceByteLength}::int, ${data.itemCount}::int, ${data.actorUserId}::uuid,
      ${data.actorMembershipId}::uuid)
    RETURNING "id"::text AS "id"`)
}

export type NewInterpretation = Omit<EnvelopeRecord['interpretations'][number], 'recordedAt'> & { envelopeId: string }
export async function insertInterpretation(data: NewInterpretation, db: DbClient): Promise<void> {
  await db.$queryRaw(Prisma.sql`
    INSERT INTO "claims_exchange_remittance_interpretations" (
      "id", "envelope_id", "organization_id", "contract_version", "binding_status", "reason_code",
      "source_checkpoint_sha256", "handoff_reference")
    VALUES (
      ${data.id}::uuid, ${data.envelopeId}::uuid, ${data.organizationId}::uuid, ${data.contractVersion}, ${data.bindingStatus},
      ${data.reasonCode}, ${data.sourceCheckpointSha256}, ${data.handoffReference})
    RETURNING "id"::text AS "id"`)
}
