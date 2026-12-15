import { randomUUID } from 'node:crypto'
import { Prisma } from '../../../generated/prisma/client.ts'
import { prisma } from '../../shared/database/prisma.ts'
import type { DbClient } from '../../shared/database/database.types.ts'
import { withReadSnapshot } from '../../shared/database/read-snapshot.ts'
import { isLockUnavailable, lockRowForUpdate } from '../../shared/database/row-lock.ts'
import { concurrencyProbe } from '../../shared/testing/concurrency-probe.ts'
import { recordAuditEvent } from '../audit/audit.service.ts'
// D10 (Q2) — the CRG submission coding reader, by its exact owner name: one import and one call. The CRG facts remain
// owned by CRG; the status is compared only through CRG's exported vocabulary.
import { getSubmissionCodingProvenanceOf } from '../coding-validation/coding-validation.service.ts'
import { verificationStatuses } from '../coding-validation/coding-validation.types.ts'
import type { RouteCandidate } from '../claims-exchange-route/route.types.ts'
import { correctionLineageDigest } from './outbox.lineage.ts'
import {
  decodeFrozen,
  readCorrectionChain,
  readCurrentEncounterFacility,
  readDubaiExternalSchema,
  readFacility,
  readFrozenSource,
  readLifecycle,
  readLinksNaming,
  readProfileVersion,
  readRegulatoryProfile,
  readRouteCandidate,
  readSubmissionHead,
  recomputedDigests,
} from './outbox.owner-readers.ts'
import { admitsEvent, reduceOutboxIntent } from './outbox.reducer.ts'
import {
  findActorMembership,
  findExactEvent,
  findIntentById,
  findIntentByKey,
  findIntentEvents,
  findIntentsOfSubmission,
  insertEvent,
  insertIntent,
  lockForWrite,
  outboxWriter,
  readSnapshotInstant,
  type EventRecord,
  type IntentRecord,
  type NewEvent,
  type NewIntent,
} from './outbox.repository.ts'
import {
  MESSAGES,
  OUTBOX_CONTRACT,
  type Environment,
  type EventRequest,
  type IntentListView,
  type OutboxErrorCode,
  type OutboxEventCode,
  type OutboxIntentView,
  type OutboxResult,
  type OutboxResultDetail,
  type RegisterAnswer,
  type RouteType,
  type SystemHoldReason,
} from './outbox.types.ts'
import { canonicalId, validateEventBody, validateIntentBody } from './outbox.validation.ts'

// A9.5 D3, D6, D7 — every write is one SERIALIZABLE transaction in one deterministic order:
//   Phase A (no transaction, no lock): the route has answered 401, 400 and 404/403; the submission's immutable Claim and
//     frozen bytes are read and the frozen header is decoded only to know which facility to lock.
//   B1 the Claim row FOR UPDATE NOWAIT — always the first statement (the lock every A6.2–A6.9 writer takes);
//   B2 the FROZEN header facility row FOR UPDATE NOWAIT (the lock A9.1 and A2 writers take);
//   B3 full source and scope integrity (K2): A6.7 digests and seal, strict decode with the owner re-encode, the decoded
//      version, SC1–SC9 including A9.2's candidate — any failure is 409 INTEGRITY before any write;
//   B4 an existing key is answered by D4 (200 exact replay or 409 KEY_CONFLICT) — no gate below runs for it;
//   B5 A6.8 RELEASE_ELIGIBLE; B6 not corrected (A6.9); B7 Dubai only: A9.4 EXTERNAL_SCHEMA as a gate;
//   B8 the disposition matrix; insert intent + REGISTER_INTENT → one journal row, all on the writer login (Q21).
// A busy Claim or facility is waited for outside the transaction and the decision starts again on a fresh snapshot,
// within a bounded time budget with jitter. A serialization failure, deadlock or unique collision is retried (bounded,
// 3). An unknown commit outcome is reconciled against the exact attempted event and never re-inserted. The database
// guards re-check every rule they can on the same rows; the write boundary makes any other direct write fail closed.

class OutboxRefusal extends Error {
  readonly code: OutboxErrorCode
  readonly check: string | null
  constructor(code: OutboxErrorCode, check: string | null = null) {
    super(MESSAGES[code])
    this.code = code
    this.check = check
  }
}

function refuse(code: OutboxErrorCode, check: string | null = null): never {
  throw new OutboxRefusal(code, check)
}

const INTEGRITY = 'CLAIMS_EXCHANGE_OUTBOX_INTEGRITY' as const
const MAX_ATTEMPTS = 3
// A busy row is not a conflict: the decision starts again once the holder has finished, within this budget.
const LOCK_WAIT_BUDGET_MS = 30_000
const jitter = () => new Promise((resolve) => setTimeout(resolve, 5 + Math.floor(Math.random() * 21)))

const [VERIFIED_AS_RECORDED] = verificationStatuses

// F5 (shared retry register) — a serialization failure, a deadlock or a competing writer's unique key, retried on a
// fresh transaction. A 40001 raised at COMMIT reaches here as a DriverAdapterError of kind TransactionWriteConflict.
const isRetryable = (error: unknown) =>
  (error instanceof Prisma.PrismaClientKnownRequestError && (error.code === 'P2034' || error.code === 'P2002')) ||
  (error instanceof Error && error.name === 'DriverAdapterError' && (error.cause as { kind?: unknown } | undefined)?.kind === 'TransactionWriteConflict') ||
  (error instanceof Error && /could not serialize access|40001|deadlock detected|40P01|duplicate key value violates unique constraint|23505/.test(error.message))

// A lost connection or transaction leaves the outcome unknown: never written again blindly.
const isUnknownOutcome = (error: unknown) =>
  (error instanceof Prisma.PrismaClientKnownRequestError && ['P1001', 'P1002', 'P1008', 'P1017', 'P2028'].includes(error.code)) ||
  (error instanceof Error && /Connection terminated|ECONNRESET|server closed the connection|Transaction already closed|Transaction API error/i.test(error.message))

// The database guards are the backstop behind every service check; each refusal keeps its contract code.
type WriteKind = 'REGISTER' | 'EVENT'
function guardCode(error: unknown, kind: WriteKind): OutboxErrorCode | null {
  if (!(error instanceof Error)) return null
  const m = error.message
  if (/claims_exchange_outbox_member/.test(m)) return 'FORBIDDEN'
  if (/claims_exchange_outbox_predecessor/.test(m)) return 'CLAIMS_EXCHANGE_OUTBOX_PREDECESSOR_MISMATCH'
  if (/claims_exchange_outbox_transition/.test(m)) return 'CLAIMS_EXCHANGE_OUTBOX_TRANSITION_REFUSED'
  if (/claims_exchange_outbox_release/.test(m)) return kind === 'REGISTER' ? 'CLAIMS_EXCHANGE_OUTBOX_NOT_RELEASED' : 'CLAIMS_EXCHANGE_OUTBOX_TRANSITION_REFUSED'
  if (/claims_exchange_outbox_correction/.test(m)) return kind === 'REGISTER' ? 'CLAIMS_EXCHANGE_OUTBOX_CORRECTION_CONFLICT' : 'CLAIMS_EXCHANGE_OUTBOX_TRANSITION_REFUSED'
  if (/claims_exchange_outbox_(scope|integrity|header)/.test(m)) return INTEGRITY
  if (/claims_exchange_outbox_(boundary|time|sequence|registration)|claims_exchange_outbox_(intents|events) is append-only/.test(m)) return 'CLAIMS_EXCHANGE_OUTBOX_CONFLICT'
  return null
}

const strip = <T>(result: OutboxResultDetail<T>): OutboxResult<T> => (result.ok ? result : { ok: false, code: result.code, message: result.message })

// ---- B3 — full source and scope integrity (K2, D5a) ----------------------------------------------------------------

type SourceInput = { submissionId: string; claimId: string; organizationId: string; routeType: RouteType; environment: Environment; lockedFacilityId: string }

type Source = {
  facilityId: string
  facilityRegulatoryProfileId: string
  submissionContract: string
  payloadSchema: string
  payloadSha256: string
  manifestSha256: string
  packageSealSha256: string
  candidate: RouteCandidate
  lifecycle: { state: string; lastEventId: string | null; lastSequence: number }
  priorOfLink: boolean
  lineageDigest: string
}

const CONTRACT_PAIRS: Readonly<Record<string, string>> = { 'A6-SUBMISSION-1': 'A6-PAYLOAD-1', 'A6-SUBMISSION-2': 'A6-PAYLOAD-2' }

// The service is the only full validator: every step below must hold before any write, in this order. A failure is 409
// INTEGRITY with an internal check id that never reaches a client. Nothing is repaired, re-selected or defaulted.
async function establishSource(input: SourceInput, tx: DbClient): Promise<Source> {
  const fail = (check: string): never => refuse(INTEGRITY, check)
  const { submissionId, claimId, organizationId, routeType, environment } = input

  // (1) A6.7's own read of the exact frozen bytes (it verifies the stored digests).
  const frozen = await readFrozenSource(claimId, submissionId, tx)
  if (!frozen.ok) return fail(frozen.reason === 'DIGEST' ? 'B3_OWNER_DIGESTS' : 'SC1')
  const submission = frozen.value.submission
  // (2) The payload and manifest digests and the package seal recomputed with A6.7's own exports.
  const digests = recomputedDigests(frozen.value)
  if (digests.payloadSha256 !== submission.payloadSha256) return fail('B3_PAYLOAD_DIGEST')
  if (digests.manifestSha256 !== submission.evidencePackage.manifestSha256) return fail('B3_MANIFEST_DIGEST')
  if (digests.packageSealSha256 === null || digests.packageSealSha256 !== submission.evidencePackage.packageSealSha256) return fail('B3_SEAL')
  // (3) Strict decode under the literal version, proved by the owner re-encode (A9.4's decoder).
  const header = decodeFrozen(frozen.value.canonicalPayloadBytes)
  if (!header) return fail('B3_DECODE')
  // SC1 — the freeze belongs to the Claim.
  if (submission.claimId !== claimId) return fail('SC1')
  // SC2 / (4) — the decoded version is the freeze's payload schema, of a supported contract pair.
  if (CONTRACT_PAIRS[submission.submissionContractVersion] !== submission.payloadSchemaVersion || header.version !== submission.payloadSchemaVersion) return fail('SC2')
  // SC3 — the frozen header facility is the Claim's current encounter facility (and the facility locked at B2).
  if (header.facilityId !== (await readCurrentEncounterFacility(claimId, tx)) || header.facilityId !== input.lockedFacilityId) return fail('SC3')
  // SC4 — the frozen regulatory profile belongs to that facility.
  const profile = await readRegulatoryProfile(header.facilityRegulatoryProfileId, tx)
  if (!profile || profile.facilityId !== header.facilityId) return fail('SC4')
  // SC5 — the facility's organization is the submission's (and so the caller's membership organization).
  const facility = await readFacility(header.facilityId, tx)
  if (!facility || facility.organizationId !== organizationId) return fail('SC5')
  // SC6 — A9.2's candidate for exactly this organization, frozen facility, route and environment.
  const selection = await readRouteCandidate(header.facilityId, routeType, environment, tx)
  if (!selection.ok) return fail('SC6')
  const candidate = selection.value
  if (candidate.organizationId !== organizationId || candidate.facilityId !== header.facilityId || candidate.routeType !== routeType || candidate.environment !== environment) return fail('SC6')
  // SC7 — the candidate's regulatory profile, when present, is the frozen one.
  if (candidate.regulatoryProfileId !== null && candidate.regulatoryProfileId !== header.facilityRegulatoryProfileId) return fail('SC7')
  // SC8 — a Dubai route needs the frozen jurisdiction AE-DU.
  if (routeType === 'DUBAI_DHPO_ECLAIMLINK' && header.jurisdictionCode !== 'AE-DU') return fail('SC8')
  // SC9 — the candidate's profile version and fingerprint, when present, are a version of that exact scope.
  if ((candidate.profileVersionId === null) !== (candidate.profileFingerprintSha256 === null)) return fail('SC9')
  if (candidate.profileVersionId !== null) {
    const version = await readProfileVersion(header.facilityId, candidate.profileVersionId, tx)
    if (!version || version.facilityId !== header.facilityId || version.routeType !== routeType || version.environment !== environment || version.fingerprint !== candidate.profileFingerprintSha256)
      return fail('SC9')
  }

  // The owner facts used by B4–B6 and the replay conditions. A history the owner cannot trust is an integrity refusal.
  const lifecycle = await readLifecycle(submissionId, tx)
  if (!lifecycle) return fail('B3_LIFECYCLE_OWNER')
  const chain = await readCorrectionChain(claimId, tx)
  if (!chain) return fail('B3_CORRECTION_OWNER')
  const naming = await readLinksNaming(submissionId, tx)
  if ([naming.asPrior, naming.asCorrected].some((link) => link !== null && link.claimId !== claimId)) return fail('B6_FOREIGN_LINK')
  return {
    facilityId: header.facilityId,
    facilityRegulatoryProfileId: header.facilityRegulatoryProfileId,
    submissionContract: submission.submissionContractVersion,
    payloadSchema: submission.payloadSchemaVersion,
    payloadSha256: submission.payloadSha256,
    manifestSha256: submission.evidencePackage.manifestSha256,
    packageSealSha256: submission.evidencePackage.packageSealSha256,
    candidate,
    lifecycle,
    priorOfLink: naming.asPrior !== null || chain.some((link) => link.priorSubmissionId === submissionId),
    lineageDigest: correctionLineageDigest(claimId, chain),
  }
}

// ---- B7/B8 — the disposition matrix (D3) ---------------------------------------------------------------------------

// The registration's system hold reason (null = STAGED_SYNTHETIC). A Dubai row is always HELD under this contract.
// mode GATE: A9.4's own integrity refusal refuses the registration (409 INTEGRITY). mode REPLAY (R4): an existing key
// never receives an A9.4 code, so the same refusal only means the replay conditions do not hold (KEY_CONFLICT).
async function registrationReason(submissionId: string, routeType: RouteType, environment: Environment, candidate: RouteCandidate, tx: DbClient, mode: 'GATE' | 'REPLAY'): Promise<SystemHoldReason | null> {
  const refusal = (check: string): never => (mode === 'GATE' ? refuse(INTEGRITY, check) : refuse('CLAIMS_EXCHANGE_OUTBOX_KEY_CONFLICT', check))
  if (routeType === 'CONTROLLED_SYNTHETIC') return candidate.status === 'ROUTE_CANDIDATE' ? null : 'PROFILE_UNUSABLE'
  const mapping = await readDubaiExternalSchema(submissionId, routeType, environment, tx)
  if (!mapping.ok) return refusal('B7_A94')
  if (candidate.status !== 'ROUTE_CANDIDATE') return 'PROFILE_UNUSABLE'
  const coding = await getSubmissionCodingProvenanceOf(submissionId, tx)
  if (!coding.ok) return refusal('B7_CRG')
  return coding.value.verificationStatus === VERIFIED_AS_RECORDED ? 'EXTERNAL_CONFORMANCE_PENDING' : 'RIGHTS_NOT_ESTABLISHED'
}

// ---- views (§5, §7) ------------------------------------------------------------------------------------------------

function toEventView(event: EventRecord) {
  return {
    eventId: event.id,
    sequence: event.sequence,
    eventCode: event.eventCode as OutboxEventCode,
    reasonCode: event.reasonCode,
    priorEventId: event.priorEventId,
    actorUserId: event.actorUserId,
    recordedAt: event.recordedAt.toISOString(),
  }
}

// The intent as recorded, its ordered events, and the RECORDED disposition derived by the one pure reducer. A history
// the reducer cannot trust is an integrity refusal (T079); nothing is guessed.
async function readView(intent: IntentRecord, tx: DbClient): Promise<OutboxIntentView> {
  const events = await findIntentEvents(intent.id, tx)
  const reduced = reduceOutboxIntent(events)
  if (!reduced.ok) return refuse(INTEGRITY, `HISTORY_${reduced.reason}`)
  return {
    contractVersion: OUTBOX_CONTRACT,
    intentId: intent.id,
    intentKind: 'CLAIM_SUBMISSION',
    submissionId: intent.submissionId,
    claimId: intent.claimId,
    organizationId: intent.organizationId,
    facilityId: intent.facilityId,
    facilityRegulatoryProfileId: intent.facilityRegulatoryProfileId,
    routeType: intent.routeType as RouteType,
    environment: intent.environment as Environment,
    profileVersionId: intent.profileVersionId,
    profileFingerprintSha256: intent.profileFingerprintSha256,
    payloadSha256: intent.payloadSha256,
    manifestSha256: intent.manifestSha256,
    packageSealSha256: intent.packageSealSha256,
    releaseEventId: intent.releaseEventId,
    releaseLastSequence: intent.releaseLastSequence,
    correctionLineageDigest: intent.correctionLineageDigest,
    registeredDisposition: reduced.registeredDisposition,
    disposition: reduced.disposition,
    holdKind: reduced.holdKind,
    holdReason: reduced.holdReason,
    latestEventId: reduced.latestEventId,
    lastSequence: reduced.lastSequence,
    events: events.map(toEventView),
    transportAuthorized: false,
    evaluatedAt: await readSnapshotInstant(tx),
  }
}

async function readViewById(intentId: string, tx: DbClient): Promise<OutboxIntentView> {
  const intent = await findIntentById(intentId, tx)
  if (!intent) return refuse(INTEGRITY, 'INTENT_MISSING')
  return readView(intent, tx)
}

// ---- shared steps of a write ---------------------------------------------------------------------------------------

type LockTargets = { claimId: string; facilityId: string }

// B1, B2 — both locks without waiting, in the fixed order. A missing Claim is NOT_FOUND; a missing frozen facility is an
// integrity refusal (the frozen bytes name it).
async function lockClaimThenFacility(targets: LockTargets, tx: DbClient) {
  if (!(await lockForWrite(tx, 'claims', targets.claimId))) refuse('NOT_FOUND')
  await concurrencyProbe('claimsOutbox.claim_locked')
  if (!(await lockForWrite(tx, 'facilities', targets.facilityId))) refuse(INTEGRITY, 'B2_FACILITY')
  await concurrencyProbe('claimsOutbox.facility_locked')
}

// Waits, outside any write transaction, until the current holders of the two rows have finished. Each lock is
// released at once; it only orders this decision after those writers.
async function waitForLocks(targets: LockTargets) {
  await prisma.$transaction(async (tx) => lockRowForUpdate(tx, 'claims', targets.claimId), { maxWait: 10_000, timeout: 60_000 })
  await prisma.$transaction(async (tx) => lockRowForUpdate(tx, 'facilities', targets.facilityId), { maxWait: 10_000, timeout: 60_000 })
}

// B8 / D6 — the inserts, on the writer login's transaction (D7b, Q21): only that login may insert, and only this write
// path holds its credential.
async function insertUnderWriterRole(tx: DbClient, intent: NewIntent | null, event: NewEvent) {
  if (intent) await insertIntent(intent, tx)
  await insertEvent(event, tx)
  await concurrencyProbe('claimsOutbox.inserted')
}

// D11 — one metadata-only journal row per accepted event, in the same transaction.
async function journal(intent: { id: string; organizationId: string; submissionId: string; routeType: string; environment: string; profileVersionId: string | null; profileFingerprintSha256: string | null; releaseEventId: string; correctionLineageDigest: string }, event: NewEvent, tx: DbClient) {
  await recordAuditEvent(
    {
      organizationId: intent.organizationId,
      actorUserId: event.actorUserId,
      actionCode: 'claims_exchange_outbox.recorded',
      entityType: 'CLAIMS_EXCHANGE_OUTBOX_EVENT',
      entityId: event.id,
      beforeState: null,
      afterState: {
        intentId: intent.id,
        eventId: event.id,
        submissionId: intent.submissionId,
        eventCode: event.eventCode,
        reasonCode: event.reasonCode,
        sequence: event.sequence,
        routeType: intent.routeType,
        environment: intent.environment,
        profileVersionId: intent.profileVersionId,
        profileFingerprintSha256: intent.profileFingerprintSha256,
        releaseEventId: intent.releaseEventId,
        correctionLineageDigest: intent.correctionLineageDigest,
        contractVersion: OUTBOX_CONTRACT,
        transportAuthorized: false,
      },
    },
    tx,
  )
  await concurrencyProbe('claimsOutbox.audited')
}

type Attempt = { event: NewEvent | null }

// The bounded write loop shared by registration and events.
async function runWrite<T>(kind: WriteKind, targets: LockTargets, work: (tx: DbClient, attempted: Attempt) => Promise<T>, reconcile: (event: NewEvent) => Promise<T | null>): Promise<OutboxResultDetail<T>> {
  const deadline = Date.now() + LOCK_WAIT_BUDGET_MS
  for (let attempt = 1; ; ) {
    const attempted: Attempt = { event: null }
    try {
      // Q21 — the whole write transaction (locks, owner reads, inserts, journal) runs on the separate writer login.
      const value = await outboxWriter().$transaction(async (tx) => work(tx, attempted), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 10_000, timeout: 60_000 })
      // After the commit: a connection lost here leaves the client without an answer although the event is recorded.
      await concurrencyProbe('claimsOutbox.committed')
      return { ok: true, value }
    } catch (error) {
      if (error instanceof OutboxRefusal) return { ok: false, code: error.code, message: error.message, check: error.check }
      if (isLockUnavailable(error)) {
        if (Date.now() > deadline) return { ok: false, code: 'CLAIMS_EXCHANGE_OUTBOX_CONFLICT', message: MESSAGES.CLAIMS_EXCHANGE_OUTBOX_CONFLICT, check: 'LOCK_BUDGET' }
        await waitForLocks(targets)
        await jitter()
        continue
      }
      if (isRetryable(error)) {
        attempt += 1
        if (attempt <= MAX_ATTEMPTS) continue
        return { ok: false, code: 'CLAIMS_EXCHANGE_OUTBOX_CONFLICT', message: MESSAGES.CLAIMS_EXCHANGE_OUTBOX_CONFLICT, check: 'RETRIES' }
      }
      const guarded = guardCode(error, kind)
      if (guarded) return { ok: false, code: guarded, message: MESSAGES[guarded], check: 'DATABASE_GUARD' }
      if (isUnknownOutcome(error)) {
        const recorded = attempted.event ? await reconcile(attempted.event).catch(() => null) : null
        if (recorded !== null) return { ok: true, value: recorded }
        return { ok: false, code: 'CLAIMS_EXCHANGE_OUTBOX_CONFLICT', message: MESSAGES.CLAIMS_EXCHANGE_OUTBOX_CONFLICT, check: 'UNKNOWN_OUTCOME' }
      }
      throw error
    }
  }
}

// D8 — an unknown outcome: the exact attempted event (id, intent, sequence, code, actor) is looked up on a fresh read.
// When it is recorded, its intent is answered as recorded (no second write); otherwise the caller gets a 409.
async function reconcileEvent(event: NewEvent): Promise<OutboxIntentView | null> {
  return withReadSnapshot(undefined, async (tx) => ((await findExactEvent(event, tx)) ? readViewById(event.intentId, tx) : null))
}

// ---- D3/D4 — registration ------------------------------------------------------------------------------------------

type RegisterPlan = { id: string; routeType: RouteType; environment: Environment; claimId: string; organizationId: string; targets: LockTargets }

// D3 Phase A on the given reader: strict id and body (A2), the submission and its immutable Claim (A3), and the frozen
// header decoded only to know which facility to lock (A4). No lock, no write.
async function planRegistration(submissionId: unknown, body: unknown, db: DbClient): Promise<OutboxResultDetail<RegisterPlan>> {
  const id = canonicalId(submissionId)
  if (id === null) return { ok: false, code: 'VALIDATION_ERROR', message: MESSAGES.VALIDATION_ERROR, check: 'A2' }
  const request = validateIntentBody(body)
  if (!request.ok) return { ok: false, code: 'VALIDATION_ERROR', message: request.message, check: 'A2' }
  const head = await readSubmissionHead(id, db)
  if (!head) return { ok: false, code: 'NOT_FOUND', message: MESSAGES.NOT_FOUND, check: 'A3' }
  const header = decodeFrozen(head.frozenPayloadBytes)
  if (!header) return { ok: false, code: INTEGRITY, message: MESSAGES[INTEGRITY], check: 'A4_DECODE' }
  return {
    ok: true,
    value: { id, routeType: request.value.routeType, environment: request.value.environment, claimId: head.claimId, organizationId: head.organizationId, targets: { claimId: head.claimId, facilityId: header.facilityId } },
  }
}

type RegistrationDecision = { kind: 'REPLAY'; intent: OutboxIntentView } | { kind: 'NEW'; intent: NewIntent; event: NewEvent }

// D3 B3–B8 up to, and not including, the write: the decision on the caller's transaction. It reads only.
async function decideRegistration(plan: RegisterPlan, actorUserId: string, tx: DbClient): Promise<RegistrationDecision> {
  const { id, routeType, environment } = plan
  const membership = await findActorMembership(plan.organizationId, actorUserId, tx)
  if (!membership) return refuse('NOT_FOUND')
  const source = await establishSource({ submissionId: id, claimId: plan.claimId, organizationId: plan.organizationId, routeType, environment, lockedFacilityId: plan.targets.facilityId }, tx)

  // B4 — an existing key: replay or conflict (D4). No gate below runs for it.
  const existing = await findIntentByKey({ organizationId: plan.organizationId, submissionId: id, routeType, environment }, tx)
  if (existing) return { kind: 'REPLAY', intent: await replayOrConflict(existing, source, tx) }

  // B5 — the exact submission is internally release eligible now.
  if (source.lifecycle.state !== 'RELEASE_ELIGIBLE' || source.lifecycle.lastEventId === null) refuse('CLAIMS_EXCHANGE_OUTBOX_NOT_RELEASED', 'B5')
  // B6 — the submission has not been corrected.
  if (source.priorOfLink) refuse('CLAIMS_EXCHANGE_OUTBOX_CORRECTION_CONFLICT', 'B6')
  // B7/B8 — the disposition matrix (Dubai: A9.4 as a gate).
  const holdReasonCode = await registrationReason(id, routeType, environment, source.candidate, tx, 'GATE')

  const intent: NewIntent = {
    id: randomUUID(),
    organizationId: plan.organizationId,
    facilityId: source.facilityId,
    facilityRegulatoryProfileId: source.facilityRegulatoryProfileId,
    claimId: plan.claimId,
    submissionId: id,
    intentKind: 'CLAIM_SUBMISSION',
    routeType,
    environment,
    profileVersionId: source.candidate.profileVersionId,
    profileFingerprintSha256: source.candidate.profileFingerprintSha256,
    submissionContract: source.submissionContract,
    payloadSchema: source.payloadSchema,
    payloadSha256: source.payloadSha256,
    manifestSha256: source.manifestSha256,
    packageSealSha256: source.packageSealSha256,
    releaseEventId: source.lifecycle.lastEventId as string,
    releaseLastSequence: source.lifecycle.lastSequence,
    correctionLineageDigest: source.lineageDigest,
    holdReasonCode,
    recordedByUserId: actorUserId,
    recordedByMembershipId: (membership as { id: string }).id,
    contractVersion: OUTBOX_CONTRACT,
  }
  const event: NewEvent = {
    id: randomUUID(),
    intentId: intent.id,
    organizationId: intent.organizationId,
    sequence: 1,
    eventCode: 'REGISTER_INTENT',
    reasonCode: holdReasonCode,
    priorEventId: null,
    actorUserId,
    actorMembershipId: intent.recordedByMembershipId,
    contractVersion: OUTBOX_CONTRACT,
  }
  return { kind: 'NEW', intent, event }
}

export async function registerOutboxIntentDetail(submissionId: unknown, body: unknown, actorUserId: string): Promise<OutboxResultDetail<RegisterAnswer>> {
  const planned = await planRegistration(submissionId, body, prisma)
  if (!planned.ok) return planned
  const plan = planned.value
  return runWrite<RegisterAnswer>(
    'REGISTER',
    plan.targets,
    async (tx, attempted) => {
      await lockClaimThenFacility(plan.targets, tx)
      const decision = await decideRegistration(plan, actorUserId, tx)
      if (decision.kind === 'REPLAY') return { replayed: true, intent: decision.intent }
      attempted.event = decision.event
      await insertUnderWriterRole(tx, decision.intent, decision.event)
      await journal(decision.intent, decision.event, tx)
      return { replayed: false, intent: await readViewById(decision.intent.id, tx) }
    },
    async (event) => {
      const view = await reconcileEvent(event)
      return view ? { replayed: false, intent: view } : null
    },
  )
}

// D4 — an existing key answers 200 only when R1–R4 all hold; otherwise 409 KEY_CONFLICT. Nothing is written either way.
// The current event-derived disposition is returned, not compared (Q15).
async function replayOrConflict(existing: IntentRecord, source: Source, tx: DbClient): Promise<OutboxIntentView> {
  const conflict = (check: string): never => refuse('CLAIMS_EXCHANGE_OUTBOX_KEY_CONFLICT', check)
  const events = await findIntentEvents(existing.id, tx)
  const reduced = reduceOutboxIntent(events)
  // R2 — a corrupted history is an integrity refusal, never a replay.
  if (!reduced.ok) return refuse(INTEGRITY, `R2_${reduced.reason}`)
  // R1 — a cancelled intent is never replayed.
  if (reduced.disposition === 'CANCELLED') return conflict('R1')
  // R3 — every immutable registration fact equals the fresh fact.
  const lifecycle = source.lifecycle
  const same =
    existing.facilityId === source.facilityId &&
    existing.facilityRegulatoryProfileId === source.facilityRegulatoryProfileId &&
    existing.submissionContract === source.submissionContract &&
    existing.payloadSchema === source.payloadSchema &&
    existing.payloadSha256 === source.payloadSha256 &&
    existing.manifestSha256 === source.manifestSha256 &&
    existing.packageSealSha256 === source.packageSealSha256 &&
    existing.contractVersion === OUTBOX_CONTRACT &&
    lifecycle.state === 'RELEASE_ELIGIBLE' &&
    existing.releaseEventId === lifecycle.lastEventId &&
    existing.releaseLastSequence === lifecycle.lastSequence &&
    existing.correctionLineageDigest === source.lineageDigest &&
    !source.priorOfLink &&
    existing.profileVersionId === source.candidate.profileVersionId &&
    existing.profileFingerprintSha256 === source.candidate.profileFingerprintSha256
  if (!same) return conflict('R3')
  // R4 — a fresh evaluation of the matrix gives the same registered disposition and system reason.
  const reason = await registrationReason(existing.submissionId, existing.routeType as RouteType, existing.environment as Environment, source.candidate, tx, 'REPLAY')
  if (reason !== existing.holdReasonCode || reason !== (events[0]?.reasonCode ?? null)) return conflict('R4')
  return readView(existing, tx)
}

export async function registerOutboxIntent(submissionId: unknown, body: unknown, actorUserId: string): Promise<OutboxResult<RegisterAnswer>> {
  return strip(await registerOutboxIntentDetail(submissionId, body, actorUserId))
}

// ---- D6 — internal events ------------------------------------------------------------------------------------------

// D6 — CLEAR_INTERNAL_HOLD is revalidated fresh under the B1/B2 locks: B3 integrity and SC1–SC9; A6.8 still
// RELEASE_ELIGIBLE with the SAME release event (Q16); A6.9 lineage unchanged; the candidate a ROUTE_CANDIDATE with the
// same profile version and fingerprint. Any failure is 409 TRANSITION_REFUSED and the intent stays HELD.
async function revalidateForClear(intent: IntentRecord, tx: DbClient) {
  const refused = (check: string): never => refuse('CLAIMS_EXCHANGE_OUTBOX_TRANSITION_REFUSED', check)
  let source: Source
  try {
    source = await establishSource(
      { submissionId: intent.submissionId, claimId: intent.claimId, organizationId: intent.organizationId, routeType: intent.routeType as RouteType, environment: intent.environment as Environment, lockedFacilityId: intent.facilityId },
      tx,
    )
  } catch (error) {
    if (error instanceof OutboxRefusal) return refused(`CLEAR_${error.check ?? 'SOURCE'}`)
    throw error
  }
  if (source.facilityId !== intent.facilityId || source.facilityRegulatoryProfileId !== intent.facilityRegulatoryProfileId) return refused('CLEAR_SCOPE')
  if (source.payloadSha256 !== intent.payloadSha256 || source.manifestSha256 !== intent.manifestSha256 || source.packageSealSha256 !== intent.packageSealSha256) return refused('CLEAR_DIGESTS')
  if (source.lifecycle.state !== 'RELEASE_ELIGIBLE' || source.lifecycle.lastEventId !== intent.releaseEventId || source.lifecycle.lastSequence !== intent.releaseLastSequence) return refused('CLEAR_RELEASE')
  if (source.priorOfLink || source.lineageDigest !== intent.correctionLineageDigest) return refused('CLEAR_LINEAGE')
  const candidate = source.candidate
  if (candidate.status !== 'ROUTE_CANDIDATE' || candidate.profileVersionId !== intent.profileVersionId || candidate.profileFingerprintSha256 !== intent.profileFingerprintSha256) return refused('CLEAR_ROUTE')
}

type EventPlan = { id: string; request: EventRequest; targets: LockTargets }

// D6 Phase A on the given reader: strict id and body, and the intent's immutable Claim and frozen facility (the row
// never changes, so they are read before the locks and verified again under them).
async function planEvent(intentId: unknown, body: unknown, db: DbClient): Promise<OutboxResultDetail<EventPlan>> {
  const id = canonicalId(intentId)
  if (id === null) return { ok: false, code: 'VALIDATION_ERROR', message: MESSAGES.VALIDATION_ERROR, check: 'A2' }
  const validated = validateEventBody(body)
  if (!validated.ok) return { ok: false, code: 'VALIDATION_ERROR', message: validated.message, check: 'A2' }
  const owner = await findIntentById(id, db)
  if (!owner) return { ok: false, code: 'NOT_FOUND', message: MESSAGES.NOT_FOUND, check: 'A3' }
  return { ok: true, value: { id, request: validated.value, targets: { claimId: owner.claimId, facilityId: owner.facilityId } } }
}

// D6 up to, and not including, the write, on the caller's transaction: the intent's organization (404), the predecessor
// (409 PREDECESSOR_MISMATCH), legality (409 TRANSITION_REFUSED) and, for CLEAR, the fresh revalidation. It reads only.
async function decideEvent(plan: EventPlan, actorUserId: string, tx: DbClient): Promise<{ intent: IntentRecord; event: NewEvent }> {
  const intent = await findIntentById(plan.id, tx)
  if (!intent) return refuse('NOT_FOUND')
  const membership = await findActorMembership(intent.organizationId, actorUserId, tx)
  if (!membership) return refuse('NOT_FOUND')
  const reduced = reduceOutboxIntent(await findIntentEvents(intent.id, tx))
  if (!reduced.ok) return refuse(INTEGRITY, `HISTORY_${reduced.reason}`)
  const { request } = plan
  if (request.priorEventId !== reduced.latestEventId) return refuse('CLAIMS_EXCHANGE_OUTBOX_PREDECESSOR_MISMATCH', 'PREDECESSOR')
  if (!admitsEvent(reduced, request.eventCode, request.reasonCode)) return refuse('CLAIMS_EXCHANGE_OUTBOX_TRANSITION_REFUSED', 'D6')
  if (request.eventCode === 'CLEAR_INTERNAL_HOLD') await revalidateForClear(intent, tx)
  const event: NewEvent = {
    id: randomUUID(),
    intentId: intent.id,
    organizationId: intent.organizationId,
    sequence: reduced.lastSequence + 1,
    eventCode: request.eventCode,
    reasonCode: request.reasonCode,
    priorEventId: reduced.latestEventId,
    actorUserId,
    actorMembershipId: membership.id,
    contractVersion: OUTBOX_CONTRACT,
  }
  return { intent, event }
}

export async function recordOutboxEventDetail(intentId: unknown, body: unknown, actorUserId: string): Promise<OutboxResultDetail<OutboxIntentView>> {
  const planned = await planEvent(intentId, body, prisma)
  if (!planned.ok) return planned
  const plan = planned.value
  return runWrite<OutboxIntentView>(
    'EVENT',
    plan.targets,
    async (tx, attempted) => {
      await lockClaimThenFacility(plan.targets, tx)
      const { intent, event } = await decideEvent(plan, actorUserId, tx)
      attempted.event = event
      await insertUnderWriterRole(tx, null, event)
      await journal(intent, event, tx)
      return readView(intent, tx)
    },
    reconcileEvent,
  )
}

export async function recordOutboxEvent(intentId: unknown, body: unknown, actorUserId: string): Promise<OutboxResult<OutboxIntentView>> {
  return strip(await recordOutboxEventDetail(intentId, body, actorUserId))
}

// ---- internal evaluation (read-only) -------------------------------------------------------------------------------

// The exact registration or event decision the writer would make, evaluated on the CALLER's transaction with no lock and
// no write (the A9.4 `…DetailOf` precedent). It lets an owner state that no route can produce be judged inside a
// transaction that is always rolled back. It grants nothing: a NEW answer is not a recorded intent, and the writer
// re-decides everything under its own locks.
export type RegistrationEvaluation =
  | { kind: 'REPLAY'; intent: OutboxIntentView }
  | { kind: 'NEW'; registeredDisposition: 'STAGED_SYNTHETIC' | 'HELD'; holdReasonCode: SystemHoldReason | null; facilityId: string; profileVersionId: string | null; releaseEventId: string; correctionLineageDigest: string }
export type EventEvaluation = { intentId: string; sequence: number; eventCode: string; reasonCode: string | null; priorEventId: string | null }

async function evaluated<T>(run: () => Promise<T>, kind: WriteKind): Promise<OutboxResultDetail<T>> {
  try {
    return { ok: true, value: await run() }
  } catch (error) {
    if (error instanceof OutboxRefusal) return { ok: false, code: error.code, message: error.message, check: error.check }
    const guarded = guardCode(error, kind)
    if (guarded) return { ok: false, code: guarded, message: MESSAGES[guarded], check: 'DATABASE_GUARD' }
    throw error
  }
}

export async function evaluateOutboxRegistrationOf(submissionId: unknown, body: unknown, actorUserId: string, tx: DbClient): Promise<OutboxResultDetail<RegistrationEvaluation>> {
  const planned = await planRegistration(submissionId, body, tx)
  if (!planned.ok) return planned
  return evaluated(async (): Promise<RegistrationEvaluation> => {
    const decision = await decideRegistration(planned.value, actorUserId, tx)
    if (decision.kind === 'REPLAY') return decision
    const { intent } = decision
    return {
      kind: 'NEW',
      registeredDisposition: intent.holdReasonCode === null ? 'STAGED_SYNTHETIC' : 'HELD',
      holdReasonCode: intent.holdReasonCode as SystemHoldReason | null,
      facilityId: intent.facilityId,
      profileVersionId: intent.profileVersionId,
      releaseEventId: intent.releaseEventId,
      correctionLineageDigest: intent.correctionLineageDigest,
    }
  }, 'REGISTER')
}

export async function evaluateOutboxEventOf(intentId: unknown, body: unknown, actorUserId: string, tx: DbClient): Promise<OutboxResultDetail<EventEvaluation>> {
  const planned = await planEvent(intentId, body, tx)
  if (!planned.ok) return planned
  return evaluated(async () => {
    const { event } = await decideEvent(planned.value, actorUserId, tx)
    return { intentId: event.intentId, sequence: event.sequence, eventCode: event.eventCode, reasonCode: event.reasonCode, priorEventId: event.priorEventId }
  }, 'EVENT')
}

// ---- reads (§7, D12) -----------------------------------------------------------------------------------------------

async function readOrRefuse<T>(run: () => Promise<T>): Promise<OutboxResult<T>> {
  try {
    return { ok: true, value: await run() }
  } catch (error) {
    if (error instanceof OutboxRefusal) return { ok: false, code: error.code, message: error.message }
    throw error
  }
}

// D12 — the internal reader for A9.6, on the CALLER's transaction, read-only. It returns the RECORDED disposition only:
// it evaluates no current gate and claims no eligibility (K3), and it returns no payload, mapped bytes or delivery
// reference. A9.6 must re-establish every gate and any payload binding under its own approved contract.
export async function getOutboxIntentOf(intentId: unknown, tx: DbClient): Promise<OutboxResult<OutboxIntentView>> {
  const id = canonicalId(intentId)
  if (id === null) return { ok: false, code: 'NOT_FOUND', message: MESSAGES.NOT_FOUND }
  return readOrRefuse(async () => {
    const intent = await findIntentById(id, tx)
    if (!intent) return refuse('NOT_FOUND')
    return readView(intent, tx)
  })
}

// The public reads, each from one READ ONLY snapshot: no lock, no journal, no network.
export async function getOutboxIntent(intentId: unknown): Promise<OutboxResult<OutboxIntentView>> {
  return withReadSnapshot(undefined, (tx) => getOutboxIntentOf(intentId, tx))
}

export async function listSubmissionOutboxIntents(submissionId: unknown): Promise<OutboxResult<IntentListView>> {
  const id = canonicalId(submissionId)
  if (id === null) return { ok: false, code: 'VALIDATION_ERROR', message: MESSAGES.VALIDATION_ERROR }
  return withReadSnapshot(undefined, (tx) =>
    readOrRefuse(async () => {
      const intents = await findIntentsOfSubmission(id, tx)
      const items: OutboxIntentView[] = []
      for (const intent of intents) items.push(await readView(intent, tx))
      return { items }
    }),
  )
}
