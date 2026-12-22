import { randomUUID } from 'node:crypto'
import { Prisma } from '../../../generated/prisma/client.ts'
import { prisma } from '../../shared/database/prisma.ts'
import type { DbClient } from '../../shared/database/database.types.ts'
import { withReadSnapshot } from '../../shared/database/read-snapshot.ts'
import { isLockUnavailable, lockRowForUpdate } from '../../shared/database/row-lock.ts'
import { concurrencyProbe } from '../../shared/testing/concurrency-probe.ts'
import { recordAuditEvent } from '../audit/audit.service.ts'
import { getOutboxIntentOf } from '../claims-exchange-outbox/outbox.service.ts'
import { getTransportAttemptOf } from '../claims-exchange-transport/transport.service.ts'
import { listInboundEvidenceForFacilityOf, listInboundSignalsForAttemptOf } from '../claims-exchange-inbound/inbound.service.ts'
import type { AttemptView } from '../claims-exchange-transport/transport.types.ts'
import { openReasonOf } from './reconciliation.policy.ts'
import { needsNewCheckpoint, nextCaseState, reduceCase } from './reconciliation.reducer.ts'
import {
  findActorMembership,
  findCaseByAttempt,
  findCaseById,
  findCaseEvents,
  findEventsOfCases,
  findExactCaseEvent,
  insertCase,
  insertCaseEvent,
  listCasesOfFacility,
  lockForWrite,
  readSnapshotInstant,
  reconciliationWriter,
  type CaseEventRecord,
  type CaseRecord,
  type NewCase,
  type NewCaseEvent,
} from './reconciliation.repository.ts'
import { assembleCheckpoint, readEveryPage, scopeOfAttempt, type CaseScope } from './reconciliation.snapshot.ts'
import {
  NOT_ESTABLISHED,
  RECON_CONTRACT,
  SYNTHETIC_ENVIRONMENT,
  SYNTHETIC_ROUTE_TYPE,
  failure,
  type CaseEventCode,
  type CaseEventView,
  type Checkpoint,
  type EventAnswer,
  type EventRequest,
  type OpenAnswer,
  type OpenReason,
  type QuarantineCounts,
  type QueueView,
  type ReconErrorCode,
  type ReconFailure,
  type ReconResult,
  type ReconciliationView,
} from './reconciliation.types.ts'
import { canonicalId, encodeCursor, validateEventBody, validateOpenBody, validateQueuePage } from './reconciliation.validation.ts'

// A9.8 §06 — every write is one short SERIALIZABLE transaction on the separate writer login, in one fixed order:
//   Phase A (no transaction held, no lock): the route has answered 401, 404, 403 and 400; the attempt or case is read only
//     to know which Claim and facility to lock, and the actor's membership is read on the ordinary login.
//   LOCK   the Claim, then the facility, then the case when present, each FOR UPDATE NOWAIT (D08).
//   READ   A9.5, A9.6 and every page of A9.7 on this transaction's one snapshot; the complete checkpoint (C2).
//   DECIDE pure admission, or the exact predecessor, the legal transition and the checkpoint comparison.
//   APPEND the case with its OPEN_CASE, or one event; and one journal row.
// A busy row is waited for outside the transaction and the decision starts again on a fresh snapshot. A serialization
// failure, deadlock or unique collision is retried on a fresh transaction (bounded, 3). An unknown commit is looked up by
// the exact attempted event and never inserted again. An unknown INVOCATION is never retried: nothing here can send, and
// no code path creates an A9.6 attempt (D07).

class ReconRefusal extends Error {
  readonly refusal: ReconFailure
  constructor(refusal: ReconFailure) {
    super(refusal.message)
    this.refusal = refusal
  }
}
function refuse(code: ReconErrorCode, check: string | null = null): never {
  throw new ReconRefusal(failure(code, check))
}
function unwrap<T>(result: ReconResult<T>): T {
  if (!result.ok) throw new ReconRefusal(result)
  return result.value
}

const INTEGRITY = 'CLAIMS_RECONCILIATION_INTEGRITY' as const
const MAX_ATTEMPTS = 3
const LOCK_WAIT_BUDGET_MS = 30_000
// A checkpoint may read up to 100 pages, so its snapshot stays open longer than the shared default.
const SNAPSHOT_TIMEOUT_MS = 60_000
const jitter = () => new Promise((resolve) => setTimeout(resolve, 5 + Math.floor(Math.random() * 21)))

// The shared retry register: 40001, 40P01, P2034, a competing writer's unique key, and a 40001 raised at COMMIT, which
// arrives as a DriverAdapterError of kind TransactionWriteConflict (T086, T087).
const adapterKind = (error: unknown) => (error instanceof Error && error.name === 'DriverAdapterError' ? (error.cause as { kind?: unknown } | undefined)?.kind : undefined)
const isRetryable = (error: unknown) =>
  (error instanceof Prisma.PrismaClientKnownRequestError && (error.code === 'P2034' || error.code === 'P2002')) ||
  adapterKind(error) === 'TransactionWriteConflict' ||
  (error instanceof Error && /could not serialize access|40001|deadlock detected|40P01|duplicate key value violates unique constraint|23505/.test(error.message))

// The database could not be reached or the connection was lost: no outcome and no evidence conclusion may be inferred.
const isUnavailable = (error: unknown) =>
  (error instanceof Prisma.PrismaClientKnownRequestError && ['P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'P2028'].includes(error.code)) ||
  error instanceof Prisma.PrismaClientInitializationError ||
  ['DatabaseNotReachable', 'ConnectionClosed', 'SocketTimeout', 'TlsConnectionError'].includes(String(adapterKind(error))) ||
  (error instanceof Error &&
    /Connection terminated|ECONNRESET|ECONNREFUSED|server closed the connection|terminating connection|the database system is (starting up|shutting down|in recovery)|Can't reach database server|Transaction already closed|Transaction API error|timeout exceeded when trying to connect/i.test(error.message))

// The database guards are the backstop behind every service check; each refusal keeps its contract code.
function guardAnswer(error: unknown): ReconFailure | null {
  if (!(error instanceof Error)) return null
  const m = error.message
  const by = (code: ReconErrorCode) => failure(code, 'DATABASE_GUARD')
  if (/claims_exchange_reconciliation_member/.test(m)) return by('FORBIDDEN')
  if (/claims_exchange_reconciliation_predecessor/.test(m)) return by('CLAIMS_RECONCILIATION_PREDECESSOR_MISMATCH')
  if (/claims_exchange_reconciliation_(transition|checkpoint)/.test(m)) return by('CLAIMS_RECONCILIATION_TRANSITION_REFUSED')
  if (/claims_exchange_reconciliation_uncertain/.test(m)) return by('CLAIMS_RECONCILIATION_NOT_UNCERTAIN')
  if (/claims_exchange_reconciliation_(identity|source)/.test(m)) return by(INTEGRITY)
  if (/claims_exchange_reconciliation_(boundary|time|sequence|opening)|claims_exchange_reconciliation_(cases|events) is append-only/.test(m)) return by('CLAIMS_RECONCILIATION_CONFLICT')
  return null
}

// ---- owner facts (one transaction, the owners' own readers only) ------------------------------------------------------

async function readAttempt(attemptId: string, tx: DbClient): Promise<AttemptView | null> {
  const read = await getTransportAttemptOf(attemptId, tx)
  if (read.ok) return read.value
  return read.code === 'NOT_FOUND' ? null : refuse(INTEGRITY, 'ATTEMPT_OWNER')
}

// C2 — the complete checkpoint of one attempt on the caller's one snapshot: A9.5, A9.6, then every A9.7 page.
async function readCheckpoint(scope: CaseScope, attempt: AttemptView, tx: DbClient): Promise<Checkpoint> {
  const intent = await getOutboxIntentOf(attempt.outboxIntentId, tx)
  if (!intent.ok) return refuse(INTEGRITY, 'INTENT_OWNER')
  return unwrap(await assembleCheckpoint(scope, attempt, intent.value, (page) => listInboundSignalsForAttemptOf(attempt.attemptId, tx, page)))
}

const scopeOfCase = (row: CaseRecord): CaseScope => ({
  organizationId: row.organizationId,
  facilityId: row.facilityId,
  attemptId: row.attemptId,
  outboxIntentId: row.outboxIntentId,
  claimId: row.claimId,
  submissionId: row.submissionId,
  routeType: row.routeType,
  environment: row.environment,
})

// ---- views -----------------------------------------------------------------------------------------------------------

const toEventView = (event: CaseEventRecord): CaseEventView => ({
  eventId: event.id,
  sequence: event.sequence,
  eventCode: event.eventCode as CaseEventCode,
  reasonCode: event.reasonCode,
  priorEventId: event.priorEventId,
  sourceSnapshotSha256: event.sourceSnapshotSha256,
  sourceAttemptEventId: event.sourceAttemptEventId,
  sourceAttemptSequence: event.sourceAttemptSequence,
  boundSignalCount: event.boundSignalCount,
  unmappedBoundCount: event.unmappedBoundCount,
  actorUserId: event.actorUserId,
  recordedAt: event.recordedAt.toISOString(),
})

// A history the reducer cannot trust is an integrity refusal; nothing is guessed (T070).
function reducedOf(events: readonly CaseEventRecord[]) {
  const reduced = reduceCase(events)
  return reduced.ok ? reduced : refuse(INTEGRITY, `HISTORY_${reduced.reason}`)
}

function caseRowHolds(row: CaseRecord): void {
  if (row.contractVersion !== RECON_CONTRACT || row.routeType !== SYNTHETIC_ROUTE_TYPE || row.environment !== SYNTHETIC_ENVIRONMENT) refuse(INTEGRITY, 'CASE_ROW')
}

async function viewOf(row: CaseRecord, checkpoint: Checkpoint, tx: DbClient): Promise<ReconciliationView> {
  caseRowHolds(row)
  const events = await findCaseEvents(row.id, tx)
  const reduced = reducedOf(events)
  return {
    contractVersion: RECON_CONTRACT,
    caseId: row.id,
    attemptId: row.attemptId,
    outboxIntentId: row.outboxIntentId,
    submissionId: row.submissionId,
    claimId: row.claimId,
    organizationId: row.organizationId,
    facilityId: row.facilityId,
    routeType: SYNTHETIC_ROUTE_TYPE,
    environment: SYNTHETIC_ENVIRONMENT,
    caseState: reduced.state,
    openReason: reduced.openReason,
    evidenceCategory: checkpoint.evidenceCategory,
    boundSignalCount: checkpoint.boundSignalCount,
    knownSignalCount: checkpoint.knownSignalCount,
    unmappedBoundCount: checkpoint.unmappedBoundCount,
    sourceSnapshotSha256: reduced.latestSnapshotSha256,
    evidenceChanged: checkpoint.snapshotSha256 !== reduced.latestSnapshotSha256,
    lastEventId: reduced.lastEventId,
    lastSequence: reduced.lastSequence,
    events: events.map(toEventView),
    openedAt: row.openedAt.toISOString(),
    retryAuthorized: false,
    externalOutcome: NOT_ESTABLISHED,
    payerDecision: NOT_ESTABLISHED,
    paymentStatus: NOT_ESTABLISHED,
    evaluatedAt: await readSnapshotInstant(tx),
  }
}

// The case as recorded, with its attempt's checkpoint evaluated now on the same snapshot.
async function readCaseView(row: CaseRecord, tx: DbClient): Promise<ReconciliationView> {
  const attempt = (await readAttempt(row.attemptId, tx)) ?? refuse(INTEGRITY, 'ATTEMPT_MISSING')
  return viewOf(row, await readCheckpoint(scopeOfCase(row), attempt, tx), tx)
}

// ---- shared steps of a write ------------------------------------------------------------------------------------------

type LockTargets = { claimId: string; facilityId: string }
type Attempted = { event: NewCaseEvent | null }

async function lockClaimThenFacility(targets: LockTargets, tx: DbClient) {
  if (!(await lockForWrite(tx, 'claims', targets.claimId))) refuse(INTEGRITY, 'LOCK_CLAIM')
  await concurrencyProbe('claimsReconciliation.claim_locked')
  if (!(await lockForWrite(tx, 'facilities', targets.facilityId))) refuse(INTEGRITY, 'LOCK_FACILITY')
  await concurrencyProbe('claimsReconciliation.facility_locked')
}
async function lockCase(caseId: string, tx: DbClient) {
  if (!(await lockForWrite(tx, 'cases', caseId))) refuse(INTEGRITY, 'LOCK_CASE')
  await concurrencyProbe('claimsReconciliation.case_locked')
}

// Waits, outside any write transaction, until the current holders of the Claim and facility rows have finished. Every
// A9.8 writer holds the Claim before the case, so the case row is never waited for on its own.
async function waitForLocks(targets: LockTargets) {
  await prisma.$transaction(async (tx) => lockRowForUpdate(tx, 'claims', targets.claimId), { maxWait: 10_000, timeout: 60_000 })
  await prisma.$transaction(async (tx) => lockRowForUpdate(tx, 'facilities', targets.facilityId), { maxWait: 10_000, timeout: 60_000 })
}

// T110 — one metadata-only journal row per accepted event, in the same transaction.
async function journal(row: NewCase, event: NewCaseEvent, tx: DbClient) {
  await recordAuditEvent(
    {
      organizationId: row.organizationId,
      actorUserId: event.actorUserId,
      actionCode: 'claims_exchange_reconciliation.recorded',
      entityType: 'CLAIMS_EXCHANGE_RECONCILIATION_EVENT',
      entityId: event.id,
      beforeState: null,
      afterState: {
        caseId: row.id,
        eventId: event.id,
        attemptId: row.attemptId,
        outboxIntentId: row.outboxIntentId,
        submissionId: row.submissionId,
        eventCode: event.eventCode,
        reasonCode: event.reasonCode,
        sequence: event.sequence,
        sourceSnapshotSha256: event.sourceSnapshotSha256,
        sourceAttemptEventId: event.sourceAttemptEventId,
        sourceAttemptSequence: event.sourceAttemptSequence,
        boundSignalCount: event.boundSignalCount,
        unmappedBoundCount: event.unmappedBoundCount,
        contractVersion: RECON_CONTRACT,
        retryAuthorized: false,
        externalOutcome: NOT_ESTABLISHED,
      },
    },
    tx,
  )
  await concurrencyProbe('claimsReconciliation.audited')
}

function newEvent(row: NewCase, checkpoint: Checkpoint, step: { sequence: number; priorEventId: string | null; eventCode: CaseEventCode; reasonCode: string | null }, actor: Actor): NewCaseEvent {
  return {
    id: randomUUID(),
    caseId: row.id,
    organizationId: row.organizationId,
    ...step,
    sourceSnapshotSha256: checkpoint.snapshotSha256,
    sourceAttemptEventId: checkpoint.sourceAttemptEventId,
    sourceAttemptSequence: checkpoint.sourceAttemptSequence,
    boundSignalCount: checkpoint.boundSignalCount,
    unmappedBoundCount: checkpoint.unmappedBoundCount,
    actorUserId: actor.userId,
    actorMembershipId: actor.membershipId,
    contractVersion: RECON_CONTRACT,
  }
}

type Actor = { userId: string; membershipId: string }

// The bounded write loop shared by both writes. The whole transaction runs on the separate writer login.
async function runWrite<T extends { case: ReconciliationView }>(targets: LockTargets, work: (tx: DbClient, attempted: Attempted) => Promise<T>, recorded: (view: ReconciliationView) => T): Promise<ReconResult<T>> {
  const deadline = Date.now() + LOCK_WAIT_BUDGET_MS
  for (let attempt = 1; ; ) {
    const attempted: Attempted = { event: null }
    try {
      const value = await reconciliationWriter().$transaction(async (tx) => work(tx, attempted), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 10_000, timeout: 60_000 })
      // After the commit: a connection lost here leaves the client without an answer although the event is recorded.
      await concurrencyProbe('claimsReconciliation.committed')
      return { ok: true, value }
    } catch (error) {
      if (error instanceof ReconRefusal) return error.refusal
      if (isLockUnavailable(error)) {
        if (Date.now() > deadline) return failure('CLAIMS_RECONCILIATION_CONFLICT', 'LOCK_BUDGET')
        await waitForLocks(targets)
        await jitter()
        continue
      }
      if (isRetryable(error)) {
        attempt += 1
        if (attempt <= MAX_ATTEMPTS) continue
        return failure('CLAIMS_RECONCILIATION_CONFLICT', 'RETRIES')
      }
      const guarded = guardAnswer(error)
      if (guarded) return guarded
      if (isUnavailable(error)) return reconcileUnknown(attempted.event, recorded)
      throw error
    }
  }
}

// T094/T095 — the outcome of a commit is unknown. The exact attempted event is looked up on a fresh snapshot: when it is
// recorded, its case is answered; when it is not, the caller gets a 409 and nothing is inserted again. When the database
// cannot answer, no conclusion is reached (503).
async function reconcileUnknown<T>(event: NewCaseEvent | null, recorded: (view: ReconciliationView) => T): Promise<ReconResult<T>> {
  if (event === null) return failure('CLAIMS_RECONCILIATION_UNAVAILABLE', 'BEFORE_WRITE')
  return readOrRefuse(undefined, async (tx) => {
    if (!(await findExactCaseEvent(event, tx))) return refuse('CLAIMS_RECONCILIATION_CONFLICT', 'UNKNOWN_OUTCOME')
    const row = (await findCaseById(event.caseId, tx)) ?? refuse(INTEGRITY, 'CASE_MISSING')
    return recorded(await readCaseView(row, tx))
  })
}

// One READ ONLY snapshot (or the caller's own transaction). A database failure is 503, never an evidence conclusion.
async function readOrRefuse<T>(db: DbClient | undefined, run: (tx: DbClient) => Promise<T>): Promise<ReconResult<T>> {
  try {
    return { ok: true, value: await withReadSnapshot(db, run, { timeoutMs: SNAPSHOT_TIMEOUT_MS }) }
  } catch (error) {
    if (error instanceof ReconRefusal) return error.refusal
    if (db === undefined && isUnavailable(error)) return failure('CLAIMS_RECONCILIATION_UNAVAILABLE', 'READ')
    throw error
  }
}

async function actorOf(organizationId: string, userId: string, tx: DbClient): Promise<Actor> {
  const membership = (await findActorMembership(organizationId, userId, tx)) ?? refuse('NOT_FOUND')
  return { userId, membershipId: membership.id }
}

// ---- open -------------------------------------------------------------------------------------------------------------

export type OpeningEvaluation = { kind: 'EXISTING'; row: CaseRecord } | { kind: 'NEW'; openReason: OpenReason; checkpoint: Checkpoint; scope: CaseScope }

// The decision on the caller's transaction, up to and not including the write. It reads only.
async function decideOpening(attemptId: string, tx: DbClient): Promise<OpeningEvaluation> {
  const attempt = (await readAttempt(attemptId, tx)) ?? refuse('NOT_FOUND')
  const existing = await findCaseByAttempt(attemptId, tx)
  if (existing) return { kind: 'EXISTING', row: existing }
  const scope = scopeOfAttempt(attempt)
  const checkpoint = await readCheckpoint(scope, attempt, tx)
  const openReason = openReasonOf(attempt.state, checkpoint.evidenceCategory) ?? refuse('CLAIMS_RECONCILIATION_NOT_UNCERTAIN', attempt.state)
  return { kind: 'NEW', openReason, checkpoint, scope }
}

export async function openReconciliationCase(attemptId: unknown, body: unknown, actorUserId: string): Promise<ReconResult<OpenAnswer>> {
  const id = canonicalId(attemptId)
  if (id === null) return failure('VALIDATION_ERROR', 'ATTEMPT_ID')
  const request = validateOpenBody(body)
  if (!request.ok) return request
  const planned = await readOrRefuse(undefined, async (tx) => {
    const attempt = (await readAttempt(id, tx)) ?? refuse('NOT_FOUND')
    return { targets: { claimId: attempt.claimId, facilityId: attempt.facilityId }, organizationId: attempt.organizationId, actor: await actorOf(attempt.organizationId, actorUserId, tx) }
  })
  if (!planned.ok) return planned
  const { targets, organizationId, actor } = planned.value

  return runWrite<OpenAnswer>(
    targets,
    async (tx, attempted) => {
      await lockClaimThenFacility(targets, tx)
      const opening = await decideOpening(id, tx)
      if (opening.kind === 'EXISTING') {
        await lockCase(opening.row.id, tx)
        return { replayed: true, case: await readCaseView(opening.row, tx) }
      }
      if (opening.scope.claimId !== targets.claimId || opening.scope.facilityId !== targets.facilityId || opening.scope.organizationId !== organizationId) return refuse(INTEGRITY, 'LOCK_SCOPE')
      const row: NewCase = { id: randomUUID(), contractVersion: RECON_CONTRACT, ...opening.scope, openedByMembershipId: actor.membershipId }
      const event = newEvent(row, opening.checkpoint, { sequence: 1, priorEventId: null, eventCode: 'OPEN_CASE', reasonCode: opening.openReason }, actor)
      await concurrencyProbe('claimsReconciliation.before_case')
      attempted.event = event
      await insertCase(row, tx)
      await concurrencyProbe('claimsReconciliation.case_inserted')
      await insertCaseEvent(event, tx)
      await concurrencyProbe('claimsReconciliation.event_inserted')
      await journal(row, event, tx)
      const stored = (await findCaseById(row.id, tx)) ?? refuse(INTEGRITY, 'CASE_MISSING')
      return { replayed: false, case: await viewOf(stored, opening.checkpoint, tx) }
    },
    (view) => ({ replayed: false, case: view }),
  )
}

// ---- events -----------------------------------------------------------------------------------------------------------

type EventPlan = { kind: 'REPLAY'; checkpoint: Checkpoint } | { kind: 'NEW'; event: NewCaseEvent; checkpoint: Checkpoint }

// The exact predecessor (T068), the legal transition (T064), then the complete checkpoint and the comparison with the
// latest recorded one: an unchanged RECORD_SNAPSHOT is a replay without a write, an unchanged REOPEN is refused.
async function decideEvent(row: CaseRecord, request: EventRequest, actor: Actor, tx: DbClient): Promise<EventPlan> {
  caseRowHolds(row)
  const reduced = reducedOf(await findCaseEvents(row.id, tx))
  if (request.priorEventId !== reduced.lastEventId) return refuse('CLAIMS_RECONCILIATION_PREDECESSOR_MISMATCH', 'PREDECESSOR')
  if (nextCaseState(reduced.state, request.eventCode) === null) return refuse('CLAIMS_RECONCILIATION_TRANSITION_REFUSED', reduced.state)
  const attempt = (await readAttempt(row.attemptId, tx)) ?? refuse(INTEGRITY, 'ATTEMPT_MISSING')
  const checkpoint = await readCheckpoint(scopeOfCase(row), attempt, tx)
  if (needsNewCheckpoint(request.eventCode) && checkpoint.snapshotSha256 === reduced.latestSnapshotSha256) {
    return request.eventCode === 'RECORD_SNAPSHOT' ? { kind: 'REPLAY', checkpoint } : refuse('CLAIMS_RECONCILIATION_TRANSITION_REFUSED', 'SAME_CHECKPOINT')
  }
  return { kind: 'NEW', checkpoint, event: newEvent(row, checkpoint, { sequence: reduced.lastSequence + 1, priorEventId: reduced.lastEventId, eventCode: request.eventCode, reasonCode: request.reasonCode }, actor) }
}

export async function recordReconciliationEvent(caseId: unknown, body: unknown, actorUserId: string): Promise<ReconResult<EventAnswer>> {
  const id = canonicalId(caseId)
  if (id === null) return failure('VALIDATION_ERROR', 'CASE_ID')
  const request = validateEventBody(body)
  if (!request.ok) return request
  const planned = await readOrRefuse(undefined, async (tx) => {
    const row = (await findCaseById(id, tx)) ?? refuse('NOT_FOUND')
    return { targets: { claimId: row.claimId, facilityId: row.facilityId }, actor: await actorOf(row.organizationId, actorUserId, tx) }
  })
  if (!planned.ok) return planned
  const { targets, actor } = planned.value

  return runWrite<EventAnswer>(
    targets,
    async (tx, attempted) => {
      await lockClaimThenFacility(targets, tx)
      await lockCase(id, tx)
      const row = (await findCaseById(id, tx)) ?? refuse('NOT_FOUND')
      const plan = await decideEvent(row, request.value, actor, tx)
      if (plan.kind === 'NEW') {
        attempted.event = plan.event
        await insertCaseEvent(plan.event, tx)
        await concurrencyProbe('claimsReconciliation.event_inserted')
        await journal(row, plan.event, tx)
      }
      return { replayed: plan.kind === 'REPLAY', case: await viewOf(row, plan.checkpoint, tx) }
    },
    (view) => ({ replayed: false, case: view }),
  )
}

// ---- read-only evaluations -------------------------------------------------------------------------------------------

// The exact decisions of the two writes on the CALLER's transaction, with no lock and no write. They let an owner state
// that no route can produce (planted inside a transaction that is always rolled back) be judged by the code that judges
// a real request.
export async function evaluateOpeningOf(attemptId: unknown, tx: DbClient): Promise<ReconResult<OpeningEvaluation>> {
  const id = canonicalId(attemptId)
  return id === null ? failure('NOT_FOUND') : readOrRefuse(tx, (db) => decideOpening(id, db))
}
export async function evaluateEventOf(caseId: unknown, body: unknown, actorUserId: string, tx: DbClient): Promise<ReconResult<EventPlan>> {
  const id = canonicalId(caseId)
  if (id === null) return failure('NOT_FOUND')
  const request = validateEventBody(body)
  if (!request.ok) return request
  return readOrRefuse(tx, async (db) => {
    const row = (await findCaseById(id, db)) ?? refuse('NOT_FOUND')
    return decideEvent(row, request.value, await actorOf(row.organizationId, actorUserId, db), db)
  })
}

// ---- reads (§07) ------------------------------------------------------------------------------------------------------

// The internal reader for A9.9, on the CALLER's transaction, read-only: recorded governance metadata only. It never
// reports a payer outcome, a transmission or a payment.
export async function getReconciliationCaseOf(caseId: unknown, tx: DbClient): Promise<ReconResult<ReconciliationView>> {
  const id = canonicalId(caseId)
  if (id === null) return failure('NOT_FOUND')
  return readOrRefuse(tx, async (db) => readCaseView((await findCaseById(id, db)) ?? refuse('NOT_FOUND'), db))
}

// The public reads, each from one REPEATABLE READ, READ ONLY snapshot on the ordinary login: no lock, no journal.
export async function getReconciliationCase(caseId: unknown): Promise<ReconResult<ReconciliationView>> {
  const id = canonicalId(caseId)
  if (id === null) return failure('NOT_FOUND')
  return readOrRefuse(undefined, async (tx) => readCaseView((await findCaseById(id, tx)) ?? refuse('NOT_FOUND'), tx))
}

export async function getReconciliationCaseOfAttempt(attemptId: unknown): Promise<ReconResult<ReconciliationView>> {
  const id = canonicalId(attemptId)
  if (id === null) return failure('NOT_FOUND')
  return readOrRefuse(undefined, async (tx) => readCaseView((await findCaseByAttempt(id, tx)) ?? refuse('NOT_FOUND'), tx))
}

// D09 — the facility's QUARANTINED evidence, through A9.7's own facility reader, counted and never attached to a case.
async function quarantineCountsOf(facilityId: string, tx: DbClient): Promise<QuarantineCounts> {
  const pages = await readEveryPage((page) => listInboundEvidenceForFacilityOf(facilityId, tx, page))
  if (!pages.ok) {
    if (pages.limitReached) return { complete: false, total: null, byReason: null }
    throw new ReconRefusal(pages.refusal)
  }
  const byReason: Record<string, number> = {}
  let total = 0
  for (const item of pages.items) {
    if (item.correlation !== 'QUARANTINED') continue
    if (item.quarantineReason === null) return refuse(INTEGRITY, 'QUARANTINE_ITEM')
    total += 1
    byReason[item.quarantineReason] = (byReason[item.quarantineReason] ?? 0) + 1
  }
  return { complete: true, total, byReason }
}

export async function listFacilityReconciliationQueue(facilityId: unknown, query: unknown): Promise<ReconResult<QueueView>> {
  const id = canonicalId(facilityId)
  if (id === null) return failure('NOT_FOUND')
  const page = validateQueuePage(query)
  if (!page.ok) return page
  return readOrRefuse(undefined, async (tx) => {
    const rows = await listCasesOfFacility(id, page.value, tx)
    const shown = rows.slice(0, page.value.limit)
    const events = await findEventsOfCases(
      shown.map((row) => row.id),
      tx,
    )
    const items = shown.map((row) => {
      const reduced = reducedOf(events.filter((event) => event.caseId === row.id))
      return {
        caseId: row.id,
        attemptId: row.attemptId,
        outboxIntentId: row.outboxIntentId,
        caseState: reduced.state,
        openReason: reduced.openReason,
        sourceSnapshotSha256: reduced.latestSnapshotSha256,
        boundSignalCount: reduced.boundSignalCount,
        unmappedBoundCount: reduced.unmappedBoundCount,
        lastEventId: reduced.lastEventId,
        lastSequence: reduced.lastSequence,
        openedAt: row.openedAt.toISOString(),
        retryAuthorized: false as const,
        externalOutcome: NOT_ESTABLISHED,
      }
    })
    const last = shown[shown.length - 1]
    return {
      facilityId: id,
      items,
      nextCursor: rows.length > shown.length && last ? encodeCursor(last.openedAtCursor, last.id) : null,
      quarantinedEvidence: await quarantineCountsOf(id, tx),
      evaluatedAt: await readSnapshotInstant(tx),
    }
  })
}

// The organization of a case, for the routes' membership check, from the case row alone.
export async function organizationOfCase(caseId: unknown): Promise<string | null> {
  const id = canonicalId(caseId)
  return id === null ? null : ((await findCaseById(id, prisma))?.organizationId ?? null)
}
