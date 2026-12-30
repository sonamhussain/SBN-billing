import { randomUUID } from 'node:crypto'
import { Prisma } from '../../../generated/prisma/client.ts'
import { prisma } from '../../shared/database/prisma.ts'
import type { DbClient } from '../../shared/database/database.types.ts'
import { withReadSnapshot } from '../../shared/database/read-snapshot.ts'
import { isLockUnavailable, lockRowForUpdate } from '../../shared/database/row-lock.ts'
import { concurrencyProbe } from '../../shared/testing/concurrency-probe.ts'
import { recordAuditEvent } from '../audit/audit.service.ts'
import { stagedSourceOf, type StagedSource } from './remittance.fixture.ts'
import { readBoundAttempt, readFrozenIdentity } from './remittance.owner-readers.ts'
import { checkpointSha256Of, handoffOf, interpretLines, interpretationOfRow, isDatabaseUnavailable, sourceReferenceOf } from './remittance.policy.ts'
import {
  findActorMembership,
  findEnvelopeById,
  findEnvelopeByMessage,
  findEnvelopeOwnership,
  freezeMatches,
  insertEnvelope,
  insertInterpretation,
  listEnvelopesOfSubmission,
  lockForWrite,
  remittanceWriter,
  type EnvelopeRecord,
  type MessageKey,
  type NewEnvelope,
} from './remittance.repository.ts'
import {
  FIXTURE_CONTRACT,
  FIXTURE_SOURCE_ID,
  NOT_ESTABLISHED,
  REMIT_CONTRACT,
  SOURCE_KIND,
  UNKNOWN_FIXTURE_VERSION,
  failure,
  type FrozenIdentity,
  type HandoffAnswer,
  type Interpretation,
  type InventoryView,
  type RemitErrorCode,
  type RemitFailure,
  type RemitResult,
  type RemittanceView,
  type StageAnswer,
} from './remittance.types.ts'
import { canonicalId, encodeCursor, validateInventoryPage } from './remittance.validation.ts'

// A9.9 §07 and C1 — staging one registered fixture:
//   SOURCE  the server builds the exact bytes from the pinned registry and parses them. No database is involved.
//   PRE     the frozen identity of exactly the path's submission and the actor's membership, on the ordinary login, from
//           one READ ONLY snapshot.
//   WRITE   one short SERIALIZABLE transaction on the separate writer login: lock the Claim, then the facility (NOWAIT);
//           compare the frozen identity with this snapshot; look up the exact message; read the attempt and its intent
//           through their owners; append the envelope, its interpretation and one journal row.
// A busy row is waited for outside any write transaction, and PRE and WRITE start again. A serialization failure, deadlock
// or unique collision is retried from PRE (bounded, 3). An unknown commit is looked up by its exact message and digest and
// is never inserted again. Nothing here prepares, invokes or repeats a transport attempt, and nothing writes to A7.

class RemitRefusal extends Error {
  readonly refusal: RemitFailure
  constructor(refusal: RemitFailure) {
    super(refusal.message)
    this.refusal = refusal
  }
}
function refuse(code: RemitErrorCode, check: string | null = null): never {
  throw new RemitRefusal(failure(code, check))
}

const CONFLICT = 'CLAIMS_REMITTANCE_CONFLICT' as const
const INTEGRITY = 'CLAIMS_REMITTANCE_INTEGRITY' as const
const UNAVAILABLE = 'CLAIMS_REMITTANCE_UNAVAILABLE' as const
const MAX_ATTEMPTS = 3
const LOCK_WAIT_BUDGET_MS = 30_000
const jitter = () => new Promise((resolve) => setTimeout(resolve, 5 + Math.floor(Math.random() * 21)))

// 40001, 40P01, P2034, a competing writer's unique key, and a 40001 raised at COMMIT, which arrives as a
// DriverAdapterError of kind TransactionWriteConflict.
const adapterKind = (error: unknown) => (error instanceof Error && error.name === 'DriverAdapterError' ? (error.cause as { kind?: unknown } | undefined)?.kind : undefined)
const isRetryable = (error: unknown) =>
  (error instanceof Prisma.PrismaClientKnownRequestError && (error.code === 'P2034' || error.code === 'P2002')) ||
  adapterKind(error) === 'TransactionWriteConflict' ||
  (error instanceof Error && /could not serialize access|40001|deadlock detected|40P01|duplicate key value violates unique constraint|23505/.test(error.message))

// The database guards are the backstop behind every service check; each refusal keeps its contract code.
function guardAnswer(error: unknown): RemitFailure | null {
  if (!(error instanceof Error)) return null
  if (/claims_exchange_remittance_member/.test(error.message)) return failure('FORBIDDEN', 'DATABASE_GUARD')
  if (/claims_exchange_remittance_(freeze|identity|begin|scope)/.test(error.message)) return failure(INTEGRITY, 'DATABASE_GUARD')
  if (/claims_exchange_remittance_(boundary|time|pair|handoff|interpreted)|claims_exchange_remittance_(envelopes|interpretations) is append-only/.test(error.message)) return failure(CONFLICT, 'DATABASE_GUARD')
  return null
}

// ---- views -------------------------------------------------------------------------------------------------------------

// A stored row outside the closed matrix, or without its one interpretation, is an integrity refusal; nothing is guessed.
function toView(row: EnvelopeRecord): RemittanceView {
  const [stored, ...more] = row.interpretations
  if (!stored || more.length > 0 || stored.contractVersion !== REMIT_CONTRACT || stored.organizationId !== row.organizationId) return refuse(INTEGRITY, 'INTERPRETATION_ROW')
  if (row.sourceId !== FIXTURE_SOURCE_ID || row.fixtureContract !== FIXTURE_CONTRACT || row.sourceKind !== SOURCE_KIND) return refuse(INTEGRITY, 'ENVELOPE_ROW')
  const interpretation = interpretationOfRow({ ...stored, attemptId: row.attemptId, sourceSha256: row.sourceSha256 }) ?? refuse(INTEGRITY, 'RESULT_MATRIX')
  return {
    contractVersion: REMIT_CONTRACT,
    envelopeId: row.id,
    submissionId: row.submissionId,
    attemptId: row.attemptId,
    messageId: row.sourceMessageId,
    sourceSha256: row.sourceSha256,
    ...interpretation,
    externalAuthority: NOT_ESTABLISHED,
    payerAdjudication: NOT_ESTABLISHED,
    paymentStatus: NOT_ESTABLISHED,
    paymentPostingAuthorized: false,
    handoff: stored.handoffReference === null ? null : handoffOf(row.submissionId, stored.handoffReference),
    recordedAt: row.recordedAt.toISOString(),
  }
}

// ---- the decision ------------------------------------------------------------------------------------------------------

export type StagingDecision =
  | { kind: 'REPLAY'; row: EnvelopeRecord }
  | { kind: 'NEW'; attemptId: string | null; interpretation: Interpretation; checkpointSha256: string }

const messageKey = (frozen: FrozenIdentity, source: StagedSource): MessageKey => ({ organizationId: frozen.organizationId, sourceId: FIXTURE_SOURCE_ID, sourceMessageId: source.messageId })

// The whole decision on the caller's transaction, up to and not including the write. It reads only. It is exported so that
// an owner state no route can produce, planted inside a transaction that is always rolled back, is judged by the very code
// that judges a real request.
export async function decideStagingOf(frozen: FrozenIdentity, source: StagedSource, tx: DbClient): Promise<RemitResult<StagingDecision>> {
  if (!(await freezeMatches(frozen, tx))) return failure(INTEGRITY, 'STALE_FREEZE')
  const recorded = await findEnvelopeByMessage(messageKey(frozen, source), tx)
  if (recorded) return recorded.sourceSha256 === source.sourceSha256 ? { ok: true, value: { kind: 'REPLAY', row: recorded } } : failure(CONFLICT, 'MESSAGE_CHANGED')

  const decided = (interpretation: Interpretation, owners: Parameters<typeof checkpointSha256Of>[0]['owners']): RemitResult<StagingDecision> => ({
    ok: true,
    value: {
      kind: 'NEW',
      attemptId: interpretation.bindingStatus === 'SYNTHETIC_LINKED_ONLY' ? source.attemptId : null,
      interpretation,
      checkpointSha256: checkpointSha256Of({ messageId: source.messageId, sourceSha256: source.sourceSha256, manifestSha256: source.manifestSha256, frozen, owners }),
    },
  })
  if (source.fixture === null) return decided({ bindingStatus: 'UNSUPPORTED_FORMAT', reasonCode: UNKNOWN_FIXTURE_VERSION }, null)

  const read = await readBoundAttempt(frozen, source.attemptId, tx)
  switch (read.kind) {
    case 'NOT_FOUND':
      return decided({ bindingStatus: 'QUARANTINED', reasonCode: 'ATTEMPT_NOT_FOUND' }, null)
    case 'OTHER_SUBMISSION':
      return decided({ bindingStatus: 'QUARANTINED', reasonCode: 'SUBMISSION_MISMATCH' }, null)
    case 'BROKEN':
      return failure(INTEGRITY, read.check)
    case 'BOUND':
      return decided(read.begun ? interpretLines(source.fixture.lines, frozen.lineSequences) : { bindingStatus: 'QUARANTINED', reasonCode: 'ATTEMPT_NOT_BEGUN' }, { attempt: read.attempt, intent: read.intent })
  }
}

// ---- the write ---------------------------------------------------------------------------------------------------------

type Planned = { frozen: FrozenIdentity; membershipId: string }
type Attempted = { envelopeId: string; inserting: boolean }

async function planStaging(submissionId: string, actorUserId: string): Promise<RemitResult<Planned>> {
  return readOrRefuse(undefined, async (tx) => {
    const read = await readFrozenIdentity(submissionId, tx)
    if (!read.ok) return read.reason === 'MISSING' ? refuse('NOT_FOUND') : refuse(INTEGRITY, read.check)
    const membership = (await findActorMembership(read.value.organizationId, actorUserId, tx)) ?? refuse('NOT_FOUND')
    return { frozen: read.value, membershipId: membership.id }
  })
}

// T071 — one metadata-only journal row per envelope, in the same transaction. A named attempt that was not linked is not
// journaled, and no amount, currency or line is.
async function journal(envelope: NewEnvelope, interpretation: Interpretation, checkpointSha256: string, tx: DbClient) {
  await recordAuditEvent(
    {
      organizationId: envelope.organizationId,
      actorUserId: envelope.actorUserId,
      actionCode: 'claims_exchange_remittance.recorded',
      entityType: 'CLAIMS_EXCHANGE_REMITTANCE_ENVELOPE',
      entityId: envelope.id,
      beforeState: null,
      afterState: {
        envelopeId: envelope.id,
        submissionId: envelope.submissionId,
        attemptId: envelope.attemptId,
        sourceId: envelope.sourceId,
        messageId: envelope.sourceMessageId,
        sourceSha256: envelope.sourceSha256,
        sourceCheckpointSha256: checkpointSha256,
        bindingStatus: interpretation.bindingStatus,
        reasonCode: interpretation.reasonCode,
        contractVersion: REMIT_CONTRACT,
        externalAuthority: NOT_ESTABLISHED,
        paymentPostingAuthorized: false,
      },
    },
    tx,
  )
  await concurrencyProbe('claimsRemittance.audited')
}

async function writeStaging({ frozen, membershipId }: Planned, source: StagedSource, actorUserId: string, attempted: Attempted, tx: DbClient): Promise<StageAnswer> {
  if (!(await lockForWrite(tx, 'claims', frozen.claimId))) return refuse(INTEGRITY, 'LOCK_CLAIM')
  await concurrencyProbe('claimsRemittance.claim_locked')
  if (!(await lockForWrite(tx, 'facilities', frozen.facilityId))) return refuse(INTEGRITY, 'LOCK_FACILITY')
  await concurrencyProbe('claimsRemittance.facility_locked')
  const decision = await decideStagingOf(frozen, source, tx)
  if (!decision.ok) throw new RemitRefusal(decision)
  if (decision.value.kind === 'REPLAY') return { replayed: true, evidence: toView(decision.value.row) }
  const { attemptId, interpretation, checkpointSha256 } = decision.value
  const envelope: NewEnvelope = {
    id: attempted.envelopeId,
    organizationId: frozen.organizationId,
    facilityId: frozen.facilityId,
    sourceId: FIXTURE_SOURCE_ID,
    sourceMessageId: source.messageId,
    submissionId: frozen.submissionId,
    attemptId,
    fixtureContract: FIXTURE_CONTRACT,
    sourceKind: SOURCE_KIND,
    sourceSha256: source.sourceSha256,
    manifestSha256: source.manifestSha256,
    sourceByteLength: source.byteLength,
    itemCount: source.itemCount,
    actorUserId,
    actorMembershipId: membershipId,
  }
  await concurrencyProbe('claimsRemittance.before_envelope')
  attempted.inserting = true
  await insertEnvelope(envelope, tx)
  await concurrencyProbe('claimsRemittance.envelope_inserted')
  await insertInterpretation(
    {
      id: randomUUID(),
      envelopeId: envelope.id,
      organizationId: envelope.organizationId,
      contractVersion: REMIT_CONTRACT,
      ...interpretation,
      sourceCheckpointSha256: checkpointSha256,
      handoffReference: interpretation.bindingStatus === 'SYNTHETIC_LINKED_ONLY' ? sourceReferenceOf(source.sourceSha256) : null,
    },
    tx,
  )
  await concurrencyProbe('claimsRemittance.interpretation_inserted')
  await journal(envelope, interpretation, checkpointSha256, tx)
  return { replayed: false, evidence: toView((await findEnvelopeById(envelope.id, tx)) ?? refuse(INTEGRITY, 'ENVELOPE_MISSING')) }
}

// Waits, outside any write transaction, until the current holders of the Claim and facility rows have finished.
async function waitForLocks({ claimId, facilityId }: FrozenIdentity) {
  await prisma.$transaction(async (tx) => lockRowForUpdate(tx, 'claims', claimId), { maxWait: 10_000, timeout: 60_000 })
  await prisma.$transaction(async (tx) => lockRowForUpdate(tx, 'facilities', facilityId), { maxWait: 10_000, timeout: 60_000 })
}

// T075 — the outcome of a commit is unknown. The exact message is looked up on a fresh snapshot: recorded with this digest,
// it is answered; absent or different, the caller gets a 409 and nothing is inserted again. When the database cannot
// answer, no conclusion is reached (503).
async function reconcileUnknown(frozen: FrozenIdentity, source: StagedSource, attempted: Attempted): Promise<RemitResult<StageAnswer>> {
  if (!attempted.inserting) return failure(UNAVAILABLE, 'BEFORE_WRITE')
  return readOrRefuse(undefined, async (tx) => {
    const row = await findEnvelopeByMessage(messageKey(frozen, source), tx)
    if (!row || row.sourceSha256 !== source.sourceSha256) return refuse(CONFLICT, 'UNKNOWN_OUTCOME')
    return { replayed: row.id !== attempted.envelopeId, evidence: toView(row) }
  })
}

export async function stageSyntheticRemittance(submissionId: unknown, body: unknown, actorUserId: string): Promise<RemitResult<StageAnswer>> {
  const id = canonicalId(submissionId)
  if (id === null) return failure('VALIDATION_ERROR', 'SUBMISSION_ID')
  const staged = stagedSourceOf(id, body)
  if (!staged.ok) return staged
  const source = staged.value
  const deadline = Date.now() + LOCK_WAIT_BUDGET_MS
  for (let attempt = 1; ; ) {
    const planned = await planStaging(id, actorUserId)
    if (!planned.ok) return planned
    const plan = planned.value
    await concurrencyProbe('claimsRemittance.pre_read')
    const attempted: Attempted = { envelopeId: randomUUID(), inserting: false }
    try {
      const value = await remittanceWriter().$transaction(async (tx) => writeStaging(plan, source, actorUserId, attempted, tx), {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        maxWait: 10_000,
        timeout: 60_000,
      })
      // After the commit: a connection lost here leaves the client without an answer although the envelope is recorded.
      await concurrencyProbe('claimsRemittance.committed')
      return { ok: true, value }
    } catch (error) {
      if (error instanceof RemitRefusal) return error.refusal
      try {
        if (isLockUnavailable(error)) {
          if (Date.now() > deadline) return failure(CONFLICT, 'LOCK_BUDGET')
          await waitForLocks(plan.frozen)
          await jitter()
          continue
        }
      } catch (waiting) {
        if (isDatabaseUnavailable(waiting)) return failure(UNAVAILABLE, 'LOCK_WAIT')
        throw waiting
      }
      if (isRetryable(error)) {
        attempt += 1
        if (attempt <= MAX_ATTEMPTS) continue
        return failure(CONFLICT, 'RETRIES')
      }
      const guarded = guardAnswer(error)
      if (guarded) return guarded
      if (isDatabaseUnavailable(error)) return reconcileUnknown(plan.frozen, source, attempted)
      throw error
    }
  }
}

// ---- reads (§08) -------------------------------------------------------------------------------------------------------

// One READ ONLY, REPEATABLE READ snapshot (or the caller's own transaction). A database failure is 503, never a conclusion.
async function readOrRefuse<T>(db: DbClient | undefined, run: (tx: DbClient) => Promise<T>): Promise<RemitResult<T>> {
  try {
    return { ok: true, value: await withReadSnapshot(db, run) }
  } catch (error) {
    if (error instanceof RemitRefusal) return error.refusal
    if (db === undefined && isDatabaseUnavailable(error)) return failure(UNAVAILABLE, 'READ')
    throw error
  }
}

export async function getRemittanceEvidence(envelopeId: unknown): Promise<RemitResult<RemittanceView>> {
  const id = canonicalId(envelopeId)
  if (id === null) return failure('NOT_FOUND')
  return readOrRefuse(undefined, async (tx) => toView((await findEnvelopeById(id, tx)) ?? refuse('NOT_FOUND')))
}

// §09 — reference-only metadata for a later A7 owner workflow. Nothing is registered, classified or marked ready in A7.
export async function getRemittanceHandoff(envelopeId: unknown): Promise<RemitResult<HandoffAnswer>> {
  const evidence = await getRemittanceEvidence(envelopeId)
  return evidence.ok ? { ok: true, value: { handoff: evidence.value.handoff } } : evidence
}

export async function listRemittanceEvidence(submissionId: unknown, query: unknown): Promise<RemitResult<InventoryView>> {
  const id = canonicalId(submissionId)
  if (id === null) return failure('NOT_FOUND')
  const page = validateInventoryPage(query)
  if (!page.ok) return page
  return readOrRefuse(undefined, async (tx) => {
    const rows = await listEnvelopesOfSubmission(id, page.value, tx)
    const shown = rows.slice(0, page.value.limit)
    const last = shown[shown.length - 1]
    return { submissionId: id, items: shown.map((row) => toView(row.record)), nextCursor: rows.length > shown.length && last ? encodeCursor(last.recordedAtCursor, last.record.id) : null }
  })
}

// The organization of an envelope, for the routes' membership check, from the envelope row alone.
export async function organizationOfEnvelope(envelopeId: unknown): Promise<string | null> {
  const id = canonicalId(envelopeId)
  return id === null ? null : ((await findEnvelopeOwnership(id, prisma))?.organizationId ?? null)
}
