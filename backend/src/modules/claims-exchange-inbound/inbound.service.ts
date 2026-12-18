import { randomUUID } from 'node:crypto'
import { Prisma } from '../../../generated/prisma/client.ts'
import type { DbClient } from '../../shared/database/database.types.ts'
import { withReadSnapshot } from '../../shared/database/read-snapshot.ts'
import { concurrencyProbe } from '../../shared/testing/concurrency-probe.ts'
import { recordAuditEvent } from '../audit/audit.service.ts'
import { getTransportAttemptOf } from '../claims-exchange-transport/transport.service.ts'
// The A9.6 export its own GET route uses for the membership check: the attempt row's organization only.
import { findAttemptOwnership } from '../claims-exchange-transport/transport.repository.ts'
import { correlate, judgeAttemptRead } from './inbound.correlation.ts'
import { classify, classifyMalformed } from './inbound.normalizer.ts'
import {
  facilityOrganizationOf,
  findEvidenceById,
  findEvidenceByKey,
  inboundWriter,
  insertEnvelope,
  insertNormalization,
  isOwnMembership,
  listEvidenceForAttempt,
  listEvidenceForFacility,
  type EvidenceRow,
} from './inbound.repository.ts'
import {
  CONTENT_ENCODING,
  FIXTURE_FORMAT,
  INBOUND_CONTRACT,
  MESSAGES,
  NOT_ESTABLISHED,
  SOURCE_AUTHORITY,
  type AdmittedEnvelope,
  type Classification,
  type Correlation,
  type FixtureIngress,
  type InboundErrorCode,
  type InboundEvidenceDto,
  type InboundResult,
  type InboundSignal,
  type IngestOutcome,
  type IngestScope,
  type Page,
  type QuarantineReason,
  type SignalReason,
} from './inbound.types.ts'
import { admitIngress, canonicalId, decodeCursor, encodeCursor, validatePage } from './inbound.validation.ts'

// A9.7 §08 — ingestion is one short SERIALIZABLE transaction on the separate writer login:
//   1–2 (no transaction) the trusted source, pinned manifest and template, encoding, message key, size, UTF-8 and closed
//       keys, format literal and marker (inbound.validation.ts); the deterministic business key (organization, source,
//       message id);
//   3–4 read the exact key: the same digest (and facility) is answered as recorded, replayed, with NOTHING written and no
//       journal (T062, T063); a different digest is 409 and the first evidence is untouched (T064);
//   5–7 the trusted scope (facility of the organization, the actor's own membership), then A9.6's own reader on THIS
//       transaction, the correlation (R1, R2) and the normalization (Q1) — independent facts;
//   8   envelope, normalization and one metadata-only journal entry, all or none (T071–T074);
//   9   a proven 40001 / P2034 / TransactionWriteConflict, or a competing writer's unique key, is retried on a FRESH
//       transaction, bounded (T076–T078); nothing else is retried;
//   10  an unknown commit outcome is reconciled by re-reading the exact key and digest, never by a blind second insert.
// A9.7 never calls the A9.6 port, never writes an A9.6 row and never resolves an attempt (T070, T080, T099).

class InboundRefusal extends Error {
  readonly code: InboundErrorCode
  constructor(code: InboundErrorCode) {
    super(MESSAGES[code])
    this.code = code
  }
}
const refuse = (code: InboundErrorCode): never => {
  throw new InboundRefusal(code)
}
const failure = <T>(code: InboundErrorCode): InboundResult<T> => ({ ok: false, code, message: MESSAGES[code] })

const MAX_ATTEMPTS = 3

// The shared retry register — a serialization failure, a deadlock or a competing writer's unique key, retried on a fresh
// transaction. A 40001 raised at COMMIT reaches here as a DriverAdapterError of kind TransactionWriteConflict (T077).
// Every other driver error is NOT a safe retry (T078).
export const isRetryable = (error: unknown) =>
  (error instanceof Prisma.PrismaClientKnownRequestError && (error.code === 'P2034' || error.code === 'P2002')) ||
  (error instanceof Error && error.name === 'DriverAdapterError' && (error.cause as { kind?: unknown } | undefined)?.kind === 'TransactionWriteConflict') ||
  (error instanceof Error && /could not serialize access|40001|deadlock detected|40P01|duplicate key value violates unique constraint|23505/.test(error.message))

// A lost connection or transaction leaves the outcome unknown: reconciled, never written again blindly (T069, T079).
export const isUnknownOutcome = (error: unknown) =>
  (error instanceof Prisma.PrismaClientKnownRequestError && ['P1001', 'P1002', 'P1008', 'P1017', 'P2028'].includes(error.code)) ||
  (error instanceof Error && /Connection terminated|ECONNRESET|server closed the connection|Transaction already closed|Transaction API error/i.test(error.message))

// The database guards are the backstop behind every service check; each refusal keeps its contract code.
function guardAnswer(error: unknown): InboundErrorCode | null {
  if (!(error instanceof Error)) return null
  const m = error.message
  if (/claims_exchange_inbound_member/.test(m)) return 'FORBIDDEN'
  if (/claims_exchange_inbound_scope/.test(m)) return 'NOT_FOUND'
  if (/claims_exchange_inbound_(begin|digest)/.test(m)) return 'CLAIMS_INBOUND_INTEGRITY'
  if (/claims_exchange_inbound_(boundary|time|pair|normalization)|claims_exchange_inbound_(envelopes|normalizations) is append-only/.test(m)) return 'CLAIMS_INBOUND_CONFLICT'
  return null
}

// ---- DTO ----------------------------------------------------------------------------------------------------------

export function toEvidenceDto(row: EvidenceRow): InboundEvidenceDto {
  return {
    contractVersion: INBOUND_CONTRACT,
    envelopeId: row.id,
    attemptId: row.matchedAttemptId,
    fixtureSourceId: row.fixtureSourceId,
    fixtureMessageId: row.fixtureMessageId,
    envelopeSha256: row.envelopeSha256,
    correlation: row.correlation as Correlation,
    signal: row.normalizedSignal as InboundSignal,
    signalReason: row.signalReason as SignalReason | null,
    quarantineReason: row.quarantineReason as QuarantineReason | null,
    sourceAuthority: SOURCE_AUTHORITY,
    externalReceiptAuthority: NOT_ESTABLISHED,
    claimAdjudication: NOT_ESTABLISHED,
    paymentStatus: NOT_ESTABLISHED,
    transportAuthorized: false,
    recordedAt: row.recordedAt.toISOString(),
  }
}

// ---- ingestion ----------------------------------------------------------------------------------------------------

function canonicalScope(scope: IngestScope): IngestScope | null {
  if (scope === null || typeof scope !== 'object') return null
  const organizationId = canonicalId(scope.organizationId)
  const facilityId = canonicalId(scope.facilityId)
  const actorUserId = canonicalId(scope.actorUserId)
  const actorMembershipId = canonicalId(scope.actorMembershipId)
  if (!organizationId || !facilityId || !actorUserId || !actorMembershipId) return null
  return { organizationId, facilityId, actorUserId, actorMembershipId }
}

// Steps 5–7 on the ingestion transaction: the classification of an admitted envelope.
async function classifyOn(admitted: AdmittedEnvelope, scope: IngestScope, tx: DbClient): Promise<Classification> {
  if (admitted.fixture === null) return classifyMalformed()
  const read = await getTransportAttemptOf(admitted.fixture.attemptId, tx)
  const decision = correlate(scope, read)
  if (decision.kind === 'INTEGRITY') return refuse('CLAIMS_INBOUND_INTEGRITY') // R1: nothing written
  return classify(admitted.fixture, decision)
}

type Attempted = { envelopeId: string | null }

async function decideIngest(admitted: AdmittedEnvelope, scope: IngestScope, attempted: Attempted, tx: DbClient): Promise<IngestOutcome> {
  const existing = await findEvidenceByKey(scope.organizationId, admitted.fixtureSourceId, admitted.fixtureMessageId, tx)
  if (existing) {
    if (existing.envelopeSha256 === admitted.envelopeSha256 && existing.facilityId === scope.facilityId) return { evidence: toEvidenceDto(existing), replayed: true }
    return refuse('CLAIMS_INBOUND_CONFLICT')
  }
  if ((await facilityOrganizationOf(scope.facilityId, tx)) !== scope.organizationId) return refuse('NOT_FOUND')
  if (!(await isOwnMembership(scope.actorMembershipId, scope.organizationId, scope.actorUserId, tx))) return refuse('FORBIDDEN')

  const classification = await classifyOn(admitted, scope, tx)
  await concurrencyProbe('claimsInbound.classified')

  const envelopeId = randomUUID()
  attempted.envelopeId = envelopeId
  const recorded = await insertEnvelope(
    {
      id: envelopeId,
      organizationId: scope.organizationId,
      facilityId: scope.facilityId,
      fixtureSourceId: admitted.fixtureSourceId,
      fixtureMessageId: admitted.fixtureMessageId,
      fixtureManifestSha256: admitted.manifestSha256,
      contentEncoding: CONTENT_ENCODING,
      envelopeBytes: admitted.bytes,
      envelopeSha256: admitted.envelopeSha256,
      formatLiteral: FIXTURE_FORMAT,
      sourceAuthority: SOURCE_AUTHORITY,
      recordedByUserId: scope.actorUserId,
      recordedByMembershipId: scope.actorMembershipId,
      contractVersion: INBOUND_CONTRACT,
    },
    tx,
  )
  await concurrencyProbe('claimsInbound.envelope_inserted')
  await insertNormalization(
    {
      id: randomUUID(),
      envelopeId,
      organizationId: scope.organizationId,
      facilityId: scope.facilityId,
      matchedAttemptId: classification.matchedAttemptId,
      correlation: classification.correlation,
      quarantineReason: classification.quarantineReason,
      normalizedSignal: classification.normalizedSignal,
      signalReason: classification.signalReason,
      sourceSignalCode: classification.sourceSignalCode,
      rawEnvelopeSha256: admitted.envelopeSha256,
      normalizerContract: INBOUND_CONTRACT,
    },
    tx,
  )
  await concurrencyProbe('claimsInbound.normalized')
  const evidence: EvidenceRow = {
    id: envelopeId,
    organizationId: scope.organizationId,
    facilityId: scope.facilityId,
    fixtureSourceId: admitted.fixtureSourceId,
    fixtureMessageId: admitted.fixtureMessageId,
    envelopeSha256: admitted.envelopeSha256,
    correlation: classification.correlation,
    matchedAttemptId: classification.matchedAttemptId,
    normalizedSignal: classification.normalizedSignal,
    signalReason: classification.signalReason,
    quarantineReason: classification.quarantineReason,
    recordedAt: recorded.recordedAt,
    recordedAtCursor: recorded.recordedAtCursor,
  }
  // One metadata-only journal entry: ids, codes and the digest. Never the bytes, the marker or any fixture text.
  await recordAuditEvent(
    {
      organizationId: scope.organizationId,
      actorUserId: scope.actorUserId,
      actionCode: 'claims_exchange_inbound.recorded',
      entityType: 'CLAIMS_EXCHANGE_INBOUND_ENVELOPE',
      entityId: envelopeId,
      beforeState: null,
      afterState: {
        envelopeId,
        facilityId: scope.facilityId,
        fixtureSourceId: admitted.fixtureSourceId,
        fixtureMessageId: admitted.fixtureMessageId,
        envelopeSha256: admitted.envelopeSha256,
        correlation: classification.correlation,
        attemptId: classification.matchedAttemptId,
        signal: classification.normalizedSignal,
        signalReason: classification.signalReason,
        quarantineReason: classification.quarantineReason,
        contractVersion: INBOUND_CONTRACT,
        sourceAuthority: SOURCE_AUTHORITY,
        transportAuthorized: false,
      },
    },
    tx,
  )
  await concurrencyProbe('claimsInbound.journaled')
  return { evidence: toEvidenceDto(evidence), replayed: false }
}

// Step 10 — an unknown outcome: the exact key is read again on a fresh snapshot. The evidence this call wrote (same id)
// is answered as recorded; identical evidence written by another delivery is a replay; anything else is 409.
async function reconcile(admitted: AdmittedEnvelope, scope: IngestScope, attempted: Attempted): Promise<IngestOutcome | null> {
  const row = await withReadSnapshot(undefined, (tx) => findEvidenceByKey(scope.organizationId, admitted.fixtureSourceId, admitted.fixtureMessageId, tx))
  if (!row || row.envelopeSha256 !== admitted.envelopeSha256 || row.facilityId !== scope.facilityId) return null
  return { evidence: toEvidenceDto(row), replayed: row.id !== attempted.envelopeId }
}

// The internal ingestion function (implementation choice 2). Called only by a trusted internal fixture caller (the
// harness); it is never mounted on any HTTP verb, webhook or callback (T030, T089, T101).
export async function ingestSyntheticInboundFixture(ingress: FixtureIngress, scope: IngestScope): Promise<InboundResult<IngestOutcome>> {
  const admitted = admitIngress(ingress)
  if (!admitted.ok) return admitted
  const trusted = canonicalScope(scope)
  if (trusted === null) return failure('VALIDATION_ERROR')
  for (let attempt = 1; ; ) {
    const attempted: Attempted = { envelopeId: null }
    try {
      const value = await inboundWriter().$transaction((tx) => decideIngest(admitted.value, trusted, attempted, tx), {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 10_000,
        timeout: 60_000,
      })
      await concurrencyProbe('claimsInbound.committed')
      return { ok: true, value }
    } catch (error) {
      if (error instanceof InboundRefusal) return failure(error.code)
      if (isRetryable(error)) {
        attempt += 1
        if (attempt <= MAX_ATTEMPTS) continue
        return failure('CLAIMS_INBOUND_CONFLICT')
      }
      const guarded = guardAnswer(error)
      if (guarded) return failure(guarded)
      if (isUnknownOutcome(error)) {
        const recorded = await reconcile(admitted.value, trusted, attempted).catch(() => null)
        return recorded ? { ok: true, value: recorded } : failure('CLAIMS_INBOUND_CONFLICT')
      }
      throw error
    }
  }
}

// ---- readers (read-only, on the caller's transaction) ---------------------------------------------------------------

function pageOf(rows: EvidenceRow[], limit: number): Page<InboundEvidenceDto> {
  const items = rows.slice(0, limit)
  const last = items[items.length - 1]
  return { items: items.map(toEvidenceDto), nextCursor: rows.length > limit && last ? encodeCursor(last.recordedAtCursor, last.id) : null }
}

function windowOf(page: unknown): InboundResult<{ after: { recordedAt: string; id: string } | null; limit: number }> {
  const checked = validatePage(page)
  if (!checked.ok) return checked
  return { ok: true, value: { after: checked.value.after === null ? null : decodeCursor(checked.value.after), limit: checked.value.limit } }
}

// One envelope's evidence, bound to the caller's organization: a foreign or missing envelope is the same NOT_FOUND.
export async function getInboundEvidenceOf(envelopeId: unknown, organizationId: string, tx: DbClient): Promise<InboundResult<InboundEvidenceDto>> {
  const id = canonicalId(envelopeId)
  if (id === null) return failure('NOT_FOUND')
  const row = await findEvidenceById(id, tx)
  if (!row || row.organizationId !== organizationId) return failure('NOT_FOUND')
  return { ok: true, value: toEvidenceDto(row) }
}

// The records BOUND to one attempt, in (recorded_at, id) order, bounded (Q4). The attempt is first read through A9.6's
// own reader on the same transaction and judged exactly as ingestion judges it (R1): a missing attempt is NOT_FOUND, and
// an inconsistent history is 409 CLAIMS_INBOUND_INTEGRITY — never an empty or partial list.
export async function listInboundSignalsForAttemptOf(attemptId: unknown, tx: DbClient, page?: unknown): Promise<InboundResult<Page<InboundEvidenceDto>>> {
  const id = canonicalId(attemptId)
  if (id === null) return failure('NOT_FOUND')
  const window = windowOf(page)
  if (!window.ok) return window
  const judged = judgeAttemptRead(await getTransportAttemptOf(id, tx))
  if (judged === 'NOT_FOUND') return failure('NOT_FOUND')
  if (judged === 'INTEGRITY') return failure('CLAIMS_INBOUND_INTEGRITY')
  return { ok: true, value: pageOf(await listEvidenceForAttempt(id, window.value, tx), window.value.limit) }
}

// Q4 — the A9.8 handoff: EVERY record of one facility (QUARANTINED, BOUND unmapped, BOUND known), immutable metadata
// only, in (recorded_at, id) order, bounded. Nothing is classified as resolved, no winner is chosen and no payer outcome
// is inferred; A9.8 cannot write A9.7 rows through this port (T096–T098).
export async function listInboundEvidenceForFacilityOf(facilityId: unknown, tx: DbClient, page?: unknown): Promise<InboundResult<Page<InboundEvidenceDto>>> {
  const id = canonicalId(facilityId)
  if (id === null) return failure('NOT_FOUND')
  const window = windowOf(page)
  if (!window.ok) return window
  return { ok: true, value: pageOf(await listEvidenceForFacility(id, window.value, tx), window.value.limit) }
}

// The public read, from one READ ONLY snapshot on the ordinary login: no lock, no journal, no network.
export async function getInboundSignalsForAttempt(attemptId: unknown, page: unknown): Promise<InboundResult<Page<InboundEvidenceDto>>> {
  return withReadSnapshot(undefined, (tx) => listInboundSignalsForAttemptOf(attemptId, tx, page))
}

// The organization of an A9.6 attempt, from the attempt row alone, for the route's membership check (as A9.6's own
// route reads it). The history is not judged here: a missing attempt, or one of an organization the caller is not a
// member of, is the identical 404; a member with both grants then gets the service's answer, which is 409
// CLAIMS_INBOUND_INTEGRITY when the history is inconsistent — the same refusal as ingestion, never hidden as a 404.
export async function organizationOfAttempt(attemptId: unknown): Promise<string | null> {
  const id = canonicalId(attemptId)
  return id === null ? null : ((await findAttemptOwnership(id))?.organizationId ?? null)
}
