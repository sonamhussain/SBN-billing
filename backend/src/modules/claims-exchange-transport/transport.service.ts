import { createHash, randomUUID } from 'node:crypto'
import { Prisma } from '../../../generated/prisma/client.ts'
import { prisma } from '../../shared/database/prisma.ts'
import type { DbClient } from '../../shared/database/database.types.ts'
import { withReadSnapshot } from '../../shared/database/read-snapshot.ts'
import { isLockUnavailable, lockRowForUpdate } from '../../shared/database/row-lock.ts'
import { concurrencyProbe } from '../../shared/testing/concurrency-probe.ts'
import { recordAuditEvent } from '../audit/audit.service.ts'
import { SUBMISSION_CONTRACT_VERSION, SUBMISSION_CONTRACT_VERSION_V2 } from '../claim-submission/claim-submission.types.ts'
import { getFrozenSubmission } from '../claim-submission/claim-submission.service.ts'
import { getCurrentLifecycle } from '../claim-lifecycle/claim-lifecycle.service.ts'
import { getCorrectionChain } from '../claim-correction/claim-correction.service.ts'
// Safeguard 1 item 7 — the CRG submission coding reader, by its exact owner name: one import and one call. The status is
// compared only through CRG's exported vocabulary, destructured by position.
import { getSubmissionCodingProvenanceOf } from '../coding-validation/coding-validation.service.ts'
import { verificationStatuses } from '../coding-validation/coding-validation.types.ts'
import { getProfileVersionOn } from '../claims-exchange-profile/claims-exchange-profile.service.ts'
import { selectRouteCandidateOf } from '../claims-exchange-route/route.service.ts'
import { getOutboxIntentOf } from '../claims-exchange-outbox/outbox.service.ts'
import { correctionLineageDigest } from '../claims-exchange-outbox/outbox.lineage.ts'
import { admitsAttemptEvent, reduceTransportAttempt } from './transport.reducer.ts'
import {
  findActorMembership,
  findAttemptById,
  findAttemptByIntent,
  findAttemptEvents,
  findExactTransportEvent,
  insertAttempt,
  insertTransportEvent,
  lockForWrite,
  readSnapshotInstant,
  transportWriter,
  type AttemptRecord,
  type NewAttempt,
  type NewTransportEvent,
  type TransportEventRecord,
} from './transport.repository.ts'
import { observedDigestOf, transportPortFor } from './transport.synthetic.ts'
import {
  EXTERNAL_RECEIPT_STATUS,
  MESSAGES,
  SYNTHETIC_ENVIRONMENT,
  SYNTHETIC_ROUTE_TYPE,
  TRANSPORT_CONTRACT,
  type AttemptView,
  type CrgCodingStatus,
  type FrozenContext,
  type InvocationAnswer,
  type InvocationRequest,
  type InvocationResult,
  type NotEligibleReason,
  type PrepareAnswer,
  type ReferReason,
  type TransportErrorCode,
  type TransportEventCode,
  type TransportResult,
} from './transport.types.ts'
import { canonicalId, validateInvocationBody, validatePrepareBody } from './transport.validation.ts'

// A9.6 — every write is one SERIALIZABLE transaction on the separate writer login, in one deterministic order:
//   Phase A (no transaction, no lock): the route has answered 401, 400, 404 and 403; the intent or attempt is read only
//     to know which Claim and facility to lock.
//   B1 the Claim row FOR UPDATE NOWAIT, B2 the facility row FOR UPDATE NOWAIT (implementation choice 2);
//   B3 the decision on this transaction's snapshot, through the owners' own readers (Safeguard 1); B4 the inserts and one
//     journal row.
// PREPARE appends CREATE_ATTEMPT only and never invokes. INVOKE is two transactions around the port (D05): T1 judges the
// eight Safeguard 1 items again and commits BEGIN_INVOCATION; only then is the in-process port called, once; T2 appends
// the observation or the referral. A refused re-validation writes nothing and the attempt stays PREPARED. Anything
// uncertain after BEGIN stays INVOCATION_UNKNOWN for A9.8: nothing is inferred and nothing is retried (D01).
// A busy Claim or facility is waited for outside the transaction and the decision starts again on a fresh snapshot,
// within a bounded time budget with jitter. A serialization failure, deadlock or unique collision is retried (bounded,
// 3). An unknown commit outcome is reconciled against the exact attempted event and never re-inserted. The database
// guards re-check every rule they can on the same rows; the write boundary makes any other direct write fail closed.

class TransportRefusal extends Error {
  readonly code: TransportErrorCode
  readonly reason: NotEligibleReason | undefined
  readonly check: string | null
  constructor(code: TransportErrorCode, check: string | null = null, reason?: NotEligibleReason) {
    super(MESSAGES[code])
    this.code = code
    this.check = check
    this.reason = reason
  }
}

function refuse(code: TransportErrorCode, check: string | null = null): never {
  throw new TransportRefusal(code, check)
}

// Safeguard 1 — a current owner fact does not allow the step: 409 with a reason naming the failed check.
function notEligible(reason: NotEligibleReason): never {
  throw new TransportRefusal('CLAIMS_TRANSPORT_NOT_ELIGIBLE', reason, reason)
}

// The service-internal answer: the client answer plus the internal check id, which never reaches a client.
export type TransportResultDetail<T> = { ok: true; value: T } | { ok: false; code: TransportErrorCode; message: string; reason?: NotEligibleReason; check: string | null }

const INTEGRITY = 'CLAIMS_TRANSPORT_INTEGRITY' as const
const MAX_ATTEMPTS = 3
// A busy row is not a conflict: the decision starts again once the holder has finished, within this budget.
const LOCK_WAIT_BUDGET_MS = 30_000
const jitter = () => new Promise((resolve) => setTimeout(resolve, 5 + Math.floor(Math.random() * 21)))

// The submission contracts whose frozen bytes A9.6 passes, unchanged, to the synthetic port (T019).
const SUPPORTED_SUBMISSION_CONTRACTS: readonly string[] = [SUBMISSION_CONTRACT_VERSION, SUBMISSION_CONTRACT_VERSION_V2]

// The shared retry register — a serialization failure, a deadlock or a competing writer's unique key, retried on a fresh
// transaction. A 40001 raised at COMMIT reaches here as a DriverAdapterError of kind TransactionWriteConflict.
const isRetryable = (error: unknown) =>
  (error instanceof Prisma.PrismaClientKnownRequestError && (error.code === 'P2034' || error.code === 'P2002')) ||
  (error instanceof Error && error.name === 'DriverAdapterError' && (error.cause as { kind?: unknown } | undefined)?.kind === 'TransactionWriteConflict') ||
  (error instanceof Error && /could not serialize access|40001|deadlock detected|40P01|duplicate key value violates unique constraint|23505/.test(error.message))

// A lost connection or transaction leaves the outcome unknown: never written again blindly (T088, T089).
const isUnknownOutcome = (error: unknown) =>
  (error instanceof Prisma.PrismaClientKnownRequestError && ['P1001', 'P1002', 'P1008', 'P1017', 'P2028'].includes(error.code)) ||
  (error instanceof Error && /Connection terminated|ECONNRESET|server closed the connection|Transaction already closed|Transaction API error/i.test(error.message))

// The database guards are the backstop behind every service check; each refusal keeps its contract code.
type WriteKind = 'PREPARE' | 'BEGIN' | 'OUTCOME'
type GuardAnswer = { code: TransportErrorCode; reason?: NotEligibleReason }
function guardAnswer(error: unknown, kind: WriteKind): GuardAnswer | null {
  if (!(error instanceof Error)) return null
  const m = error.message
  if (/claims_exchange_transport_member/.test(m)) return { code: 'FORBIDDEN' }
  if (/claims_exchange_transport_predecessor/.test(m)) return { code: 'CLAIMS_TRANSPORT_PREDECESSOR_MISMATCH' }
  if (/claims_exchange_transport_(transition|begin)/.test(m)) return { code: 'CLAIMS_TRANSPORT_TRANSITION_REFUSED' }
  if (/claims_exchange_transport_release/.test(m)) return { code: 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', reason: kind === 'PREPARE' ? 'NOT_RELEASE_ELIGIBLE' : 'RELEASE_CHANGED' }
  if (/claims_exchange_transport_correction/.test(m)) return { code: 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', reason: 'CORRECTION_CHANGED' }
  if (/claims_exchange_transport_intent/.test(m)) return { code: 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', reason: 'INTENT_NOT_STAGED' }
  if (/claims_exchange_transport_bytes/.test(m)) return { code: 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', reason: 'FROZEN_BYTES_CHANGED' }
  if (/claims_exchange_transport_seal/.test(m)) return { code: 'CLAIMS_TRANSPORT_NOT_ELIGIBLE', reason: 'SEAL_CHANGED' }
  if (/claims_exchange_transport_identity/.test(m)) return { code: INTEGRITY }
  if (/claims_exchange_transport_(boundary|time|sequence|creation)|claims_exchange_transport_(attempts|events) is append-only/.test(m)) return { code: 'CLAIMS_TRANSPORT_CONFLICT' }
  return null
}

const strip = <T>(result: TransportResultDetail<T>): TransportResult<T> =>
  result.ok ? result : result.reason === undefined ? { ok: false, code: result.code, message: result.message } : { ok: false, code: result.code, message: result.message, reason: result.reason }

const fromRefusal = <T>(error: TransportRefusal): TransportResultDetail<T> =>
  error.reason === undefined ? { ok: false, code: error.code, message: error.message, check: error.check } : { ok: false, code: error.code, message: error.message, reason: error.reason, check: error.check }

// ---- owner readers -------------------------------------------------------------------------------------------------

// Thin adapters over the owners' own exported, transaction-aware readers, pinned at aa8aed8 in the register's dependency
// table. Every read runs on the caller's transaction. No owner logic is re-implemented and no owner row is written: A6.7
// owns the frozen bytes, digests and seal; A6.8 the lifecycle; A6.9 the correction chain; A9.5 the intent, its recorded
// disposition and the lineage algorithm; CRG-01 the coding status; A9.2 the route candidate; A9.1 the profile version.
// The A9.4 mapper is not called on the synthetic route (change 2.1).

const [CRG_VERIFIED, CRG_UNVERIFIED_HISTORY] = verificationStatuses

// A9.5's D12 reader: the intent as recorded, its ordered events and the RECORDED disposition reduced by A9.5's own
// reducer now. It claims no current eligibility (K3); A9.6 judges every gate itself. null when missing or refused.
async function readIntent(intentId: string, tx: DbClient) {
  const intent = await getOutboxIntentOf(intentId, tx)
  return intent.ok ? intent.value : null
}
type IntentSource = NonNullable<Awaited<ReturnType<typeof readIntent>>>

// Safeguard 1 items 1–3 — the exact frozen bytes through A6.7's "transaction-aware internal read for A6.8/A9". The owner
// verifies both stored digests and throws its own conflict on a mismatch; that is answered as DIGEST. A submission of
// another Claim, or without its evidence package, is answered as MISSING by the owner.
type FrozenSource = NonNullable<Awaited<ReturnType<typeof getFrozenSubmission>>>
type FrozenRead = { ok: true; value: FrozenSource } | { ok: false; reason: 'DIGEST' | 'MISSING' }
async function readFrozen(claimId: string, submissionId: string, tx: DbClient): Promise<FrozenRead> {
  try {
    const frozen = await getFrozenSubmission(claimId, submissionId, tx)
    return frozen ? { ok: true, value: frozen } : { ok: false, reason: 'MISSING' }
  } catch (error) {
    if (error instanceof Error && /do not match their stored digests/.test(error.message)) return { ok: false, reason: 'DIGEST' }
    throw error
  }
}

// Safeguard 1 item 5 — A6.8's derived lifecycle and the exact event it rests on. null when the owner refuses the history.
async function readLifecycle(submissionId: string, tx: DbClient) {
  const lifecycle = await getCurrentLifecycle(submissionId, tx)
  return lifecycle.ok ? { state: lifecycle.value.state, lastEventId: lifecycle.value.lastEventId, lastSequence: lifecycle.value.lastSequence } : null
}

// Safeguard 1 item 6 — A6.9's ordered correction chain of the Claim, its lineage digest recomputed now with A9.5's own
// frozen algorithm (A9-OUTBOX-LINEAGE-1), and whether this submission is the prior of any link (a corrected freeze is
// never attempted, T029). null when the owner refuses the chain.
async function readLineage(claimId: string, submissionId: string, tx: DbClient) {
  const chain = await getCorrectionChain(claimId, tx)
  if (!chain.ok) return null
  return { digest: correctionLineageDigest(claimId, chain.value.items), corrected: chain.value.items.some((link) => link.priorSubmissionId === submissionId) }
}

// Safeguard 1 item 7 — CRG-01's coding status of the submission, in A9.6's own two names. An unverified historical status
// stays unverified; it is never promoted. null when CRG refuses (a conflict or a missing submission).
async function readCodingStatus(submissionId: string, tx: DbClient): Promise<CrgCodingStatus | null> {
  const coding = await getSubmissionCodingProvenanceOf(submissionId, tx)
  if (!coding.ok) return null
  if (coding.value.verificationStatus === CRG_VERIFIED) return 'VERIFIED_AS_RECORDED'
  if (coding.value.verificationStatus === CRG_UNVERIFIED_HISTORY) return 'LEGACY_UNVERIFIED'
  return null
}

// Safeguard 1 item 8 — A9.2 decides the route candidate for the intent's facility on this same transaction.
async function readRouteCandidate(facilityId: string, routeType: string, environment: string, tx: DbClient) {
  const selection = await selectRouteCandidateOf(facilityId, routeType, environment, tx)
  return selection.ok ? selection.value : null
}

// Safeguard 1 item 8 — A9.1's own view of one version of the facility (its route, environment and stored fingerprint).
async function readProfileVersion(facilityId: string, versionId: string, tx: DbClient) {
  const version = await getProfileVersionOn(facilityId, versionId, tx)
  return version.ok
    ? { versionId: version.value.versionId, facilityId: version.value.facilityId, routeType: version.value.routeType, environment: version.value.environment, fingerprint: version.value.configurationFingerprintSha256 }
    : null
}

// ---- Safeguard 1 — the current owner facts, judged in the transaction that records the step --------------------------

// What an attempt pins (or, at PREPARE, what the A9.5 intent pinned and the attempt will pin).
type Pins = {
  outboxIntentId: string
  organizationId: string
  facilityId: string
  claimId: string
  submissionId: string
  routeType: string
  environment: string
  profileVersionId: string | null
  profileFingerprintSha256: string | null
  payloadSha256: string
  manifestSha256: string
  packageSealSha256: string
  releaseEventId: string
  correctionLineageDigest: string
  // Set on an existing attempt (BEGIN); null at PREPARE, where they are established.
  preparedBytesSha256: string | null
  preparedBytesLength: number | null
  crgCodingStatus: CrgCodingStatus | null
}

type Judged = { bytes: Buffer; preparedBytesSha256: string; preparedBytesLength: number; crgCodingStatus: CrgCodingStatus; profileVersionId: string; profileFingerprintSha256: string }

// The intent's pinned identity, as recorded by A9.5.
const pinsOfIntent = (intent: IntentSource): Pins => ({
  outboxIntentId: intent.intentId,
  organizationId: intent.organizationId,
  facilityId: intent.facilityId,
  claimId: intent.claimId,
  submissionId: intent.submissionId,
  routeType: intent.routeType,
  environment: intent.environment,
  profileVersionId: intent.profileVersionId,
  profileFingerprintSha256: intent.profileFingerprintSha256,
  payloadSha256: intent.payloadSha256,
  manifestSha256: intent.manifestSha256,
  packageSealSha256: intent.packageSealSha256,
  releaseEventId: intent.releaseEventId,
  correctionLineageDigest: intent.correctionLineageDigest,
  preparedBytesSha256: null,
  preparedBytesLength: null,
  crgCodingStatus: null,
})

const pinsOfAttempt = (attempt: AttemptRecord): Pins => ({
  outboxIntentId: attempt.outboxIntentId,
  organizationId: attempt.organizationId,
  facilityId: attempt.facilityId,
  claimId: attempt.claimId,
  submissionId: attempt.submissionId,
  routeType: attempt.routeType,
  environment: attempt.environment,
  profileVersionId: attempt.profileVersionId,
  profileFingerprintSha256: attempt.profileFingerprintSha256,
  payloadSha256: attempt.payloadSha256,
  manifestSha256: attempt.manifestSha256,
  packageSealSha256: attempt.packageSealSha256,
  releaseEventId: attempt.releaseEventId,
  correctionLineageDigest: attempt.correctionLineageDigest,
  preparedBytesSha256: attempt.preparedBytesSha256,
  preparedBytesLength: attempt.preparedBytesLength,
  crgCodingStatus: attempt.crgCodingStatus as CrgCodingStatus,
})

// The A9.5 identity an attempt copies; at BEGIN the intent re-read now must still carry exactly the attempt's pins.
function sameIntentIdentity(intent: IntentSource, pins: Pins): boolean {
  const fromIntent = pinsOfIntent(intent)
  return (
    fromIntent.outboxIntentId === pins.outboxIntentId &&
    fromIntent.organizationId === pins.organizationId &&
    fromIntent.facilityId === pins.facilityId &&
    fromIntent.claimId === pins.claimId &&
    fromIntent.submissionId === pins.submissionId &&
    fromIntent.routeType === pins.routeType &&
    fromIntent.environment === pins.environment &&
    fromIntent.profileVersionId === pins.profileVersionId &&
    fromIntent.profileFingerprintSha256 === pins.profileFingerprintSha256 &&
    fromIntent.payloadSha256 === pins.payloadSha256 &&
    fromIntent.manifestSha256 === pins.manifestSha256 &&
    fromIntent.packageSealSha256 === pins.packageSealSha256 &&
    fromIntent.releaseEventId === pins.releaseEventId &&
    fromIntent.correctionLineageDigest === pins.correctionLineageDigest
  )
}

// The service is the only full validator: every item must hold before any write, in the order of Safeguard 1. Every
// read is the owner's own, on this transaction, independently of anything read earlier. Nothing is repaired, re-selected
// or defaulted; the first item that does not hold names the refusal.
async function judge(pins: Pins, intent: IntentSource, stage: 'PREPARE' | 'BEGIN', tx: DbClient): Promise<Judged> {
  // The only route and environment A9.6 may attempt (D03, T013, T014, T038, T039).
  if (pins.routeType !== SYNTHETIC_ROUTE_TYPE || pins.environment !== SYNTHETIC_ENVIRONMENT || transportPortFor(pins.routeType, pins.environment) === null) return notEligible('ROUTE_NOT_SYNTHETIC')

  // Items 1–3 — the A6.7 frozen bytes read again: the owner verifies its stored digests; the contract is supported; the
  // length and SHA-256 are recomputed here; the manifest digest and seal are A6.7's and the intent's.
  const frozen = await readFrozen(pins.claimId, pins.submissionId, tx)
  if (!frozen.ok) return frozen.reason === 'DIGEST' ? notEligible('FROZEN_BYTES_CHANGED') : refuse(INTEGRITY, 'FROZEN_MISSING')
  const submission = frozen.value.submission
  if (submission.submissionId !== pins.submissionId || submission.claimId !== pins.claimId) return refuse(INTEGRITY, 'FROZEN_SCOPE')
  if (!SUPPORTED_SUBMISSION_CONTRACTS.includes(submission.submissionContractVersion)) return notEligible('UNSUPPORTED_PAYLOAD_VERSION')
  const bytes = frozen.value.canonicalPayloadBytes
  const length = bytes.byteLength
  if (length <= 0 || (pins.preparedBytesLength !== null && length !== pins.preparedBytesLength)) return notEligible('FROZEN_BYTES_CHANGED')
  const sha = createHash('sha256').update(bytes).digest('hex')
  if (sha !== submission.payloadSha256 || sha !== pins.payloadSha256 || (pins.preparedBytesSha256 !== null && sha !== pins.preparedBytesSha256)) return notEligible('FROZEN_BYTES_CHANGED')
  if (submission.evidencePackage.manifestSha256 !== pins.manifestSha256 || submission.evidencePackage.packageSealSha256 !== pins.packageSealSha256) return notEligible('SEAL_CHANGED')

  // Item 4 — the A9.5 intent's chain, reduced now by A9.5's own reducer, is STAGED_SYNTHETIC (T031–T034).
  if (stage === 'BEGIN' && !sameIntentIdentity(intent, pins)) return refuse(INTEGRITY, 'INTENT_IDENTITY')
  if (intent.disposition !== 'STAGED_SYNTHETIC') return notEligible('INTENT_NOT_STAGED')

  // Item 5 — A6.8: RELEASE_ELIGIBLE now, resting on exactly the pinned release event (T023–T027).
  const lifecycle = await readLifecycle(pins.submissionId, tx)
  if (!lifecycle) return refuse(INTEGRITY, 'LIFECYCLE_OWNER')
  if (lifecycle.state !== 'RELEASE_ELIGIBLE' || lifecycle.lastEventId === null) return notEligible(stage === 'PREPARE' ? 'NOT_RELEASE_ELIGIBLE' : 'RELEASE_CHANGED')
  if (lifecycle.lastEventId !== pins.releaseEventId) return notEligible('RELEASE_CHANGED')

  // Item 6 — A6.9: the lineage digest recomputed now equals the pinned one, and the freeze has not been corrected (T028,
  // T029).
  const lineage = await readLineage(pins.claimId, pins.submissionId, tx)
  if (!lineage) return refuse(INTEGRITY, 'CORRECTION_OWNER')
  if (lineage.corrected || lineage.digest !== pins.correctionLineageDigest) return notEligible('CORRECTION_CHANGED')

  // Item 7 — CRG-01: the status read now; at BEGIN it must be the status pinned at PREPARE. Never promoted (T047).
  const coding = await readCodingStatus(pins.submissionId, tx)
  if (coding === null) return stage === 'PREPARE' ? refuse(INTEGRITY, 'CODING_OWNER') : notEligible('CODING_STATUS_CHANGED')
  if (pins.crgCodingStatus !== null && coding !== pins.crgCodingStatus) return notEligible('CODING_STATUS_CHANGED')

  // Item 8 — A9.2: still a ROUTE_CANDIDATE of exactly this scope, on the pinned profile version and fingerprint, which
  // A9.1 still holds for this facility, route and environment; transportAuthorized stays false (T035–T037, T040).
  const candidate = await readRouteCandidate(pins.facilityId, pins.routeType, pins.environment, tx)
  if (
    !candidate ||
    candidate.status !== 'ROUTE_CANDIDATE' ||
    candidate.organizationId !== pins.organizationId ||
    candidate.facilityId !== pins.facilityId ||
    candidate.routeType !== pins.routeType ||
    candidate.environment !== pins.environment ||
    candidate.transportAuthorized !== false
  )
    return notEligible('ROUTE_NOT_CANDIDATE')
  if (pins.profileVersionId === null || pins.profileFingerprintSha256 === null || candidate.profileVersionId !== pins.profileVersionId || candidate.profileFingerprintSha256 !== pins.profileFingerprintSha256)
    return notEligible('PROFILE_CHANGED')
  const version = await readProfileVersion(pins.facilityId, pins.profileVersionId, tx)
  if (!version || version.facilityId !== pins.facilityId || version.routeType !== pins.routeType || version.environment !== pins.environment || version.fingerprint !== pins.profileFingerprintSha256)
    return notEligible('PROFILE_CHANGED')

  return { bytes, preparedBytesSha256: sha, preparedBytesLength: length, crgCodingStatus: coding, profileVersionId: pins.profileVersionId, profileFingerprintSha256: pins.profileFingerprintSha256 }
}

// ---- views (§06) ---------------------------------------------------------------------------------------------------

function toEventView(event: TransportEventRecord) {
  return {
    eventId: event.id,
    sequence: event.sequence,
    eventCode: event.eventCode as TransportEventCode,
    reasonCode: event.reasonCode,
    priorEventId: event.priorEventId,
    syntheticFixtureId: event.syntheticFixtureId,
    observedSha256: event.observedSha256,
    actorUserId: event.actorUserId,
    recordedAt: event.recordedAt.toISOString(),
  }
}

// The attempt as recorded, its ordered events, and the state derived by the one pure reducer. A history the reducer
// cannot trust is an integrity refusal; nothing is guessed. Metadata and digests only: never the bytes.
async function readView(attempt: AttemptRecord, tx: DbClient): Promise<AttemptView> {
  const events = await findAttemptEvents(attempt.id, tx)
  const reduced = reduceTransportAttempt(events)
  if (!reduced.ok) return refuse(INTEGRITY, `HISTORY_${reduced.reason}`)
  if (attempt.contractVersion !== TRANSPORT_CONTRACT || attempt.routeType !== SYNTHETIC_ROUTE_TYPE || attempt.environment !== SYNTHETIC_ENVIRONMENT) return refuse(INTEGRITY, 'ATTEMPT_ROW')
  return {
    contractVersion: TRANSPORT_CONTRACT,
    attemptId: attempt.id,
    outboxIntentId: attempt.outboxIntentId,
    submissionId: attempt.submissionId,
    claimId: attempt.claimId,
    organizationId: attempt.organizationId,
    facilityId: attempt.facilityId,
    routeType: SYNTHETIC_ROUTE_TYPE,
    environment: SYNTHETIC_ENVIRONMENT,
    profileVersionId: attempt.profileVersionId,
    profileFingerprintSha256: attempt.profileFingerprintSha256,
    payloadSha256: attempt.payloadSha256,
    manifestSha256: attempt.manifestSha256,
    packageSealSha256: attempt.packageSealSha256,
    preparedBytesSha256: attempt.preparedBytesSha256,
    preparedBytesLength: attempt.preparedBytesLength,
    releaseEventId: attempt.releaseEventId,
    correctionLineageDigest: attempt.correctionLineageDigest,
    crgCodingStatus: attempt.crgCodingStatus as CrgCodingStatus,
    mappingContract: null,
    mappingDigest: null,
    state: reduced.state,
    lastEventId: reduced.lastEventId,
    lastSequence: reduced.lastSequence,
    events: events.map(toEventView),
    preparedAt: attempt.recordedAt.toISOString(),
    externalTransactionId: null,
    externalReceiptStatus: EXTERNAL_RECEIPT_STATUS,
    transportAuthorized: false,
    evaluatedAt: await readSnapshotInstant(tx),
  }
}

async function readViewById(attemptId: string, tx: DbClient): Promise<AttemptView> {
  const attempt = await findAttemptById(attemptId, tx)
  if (!attempt) return refuse(INTEGRITY, 'ATTEMPT_MISSING')
  return readView(attempt, tx)
}

// ---- shared steps of a write ---------------------------------------------------------------------------------------

type LockTargets = { claimId: string; facilityId: string }

// B1, B2 — both locks without waiting, in the fixed order. A missing Claim is NOT_FOUND; a missing facility is an
// integrity refusal (the intent names it).
async function lockClaimThenFacility(targets: LockTargets, tx: DbClient) {
  if (!(await lockForWrite(tx, 'claims', targets.claimId))) refuse('NOT_FOUND')
  await concurrencyProbe('claimsTransport.claim_locked')
  if (!(await lockForWrite(tx, 'facilities', targets.facilityId))) refuse(INTEGRITY, 'B2_FACILITY')
  await concurrencyProbe('claimsTransport.facility_locked')
}

// Waits, outside any write transaction, until the current holders of the two rows have finished. Each lock is released
// at once; it only orders this decision after those writers.
async function waitForLocks(targets: LockTargets) {
  await prisma.$transaction(async (tx) => lockRowForUpdate(tx, 'claims', targets.claimId), { maxWait: 10_000, timeout: 60_000 })
  await prisma.$transaction(async (tx) => lockRowForUpdate(tx, 'facilities', targets.facilityId), { maxWait: 10_000, timeout: 60_000 })
}

// T099 — one metadata-only journal row per accepted event, in the same transaction: fixture ids and hashes only.
async function journal(attempt: NewAttempt | AttemptRecord, event: NewTransportEvent, tx: DbClient) {
  await recordAuditEvent(
    {
      organizationId: attempt.organizationId,
      actorUserId: event.actorUserId,
      actionCode: 'claims_exchange_transport.recorded',
      entityType: 'CLAIMS_EXCHANGE_TRANSPORT_EVENT',
      entityId: event.id,
      beforeState: null,
      afterState: {
        attemptId: attempt.id,
        eventId: event.id,
        outboxIntentId: attempt.outboxIntentId,
        submissionId: attempt.submissionId,
        eventCode: event.eventCode,
        reasonCode: event.reasonCode,
        sequence: event.sequence,
        syntheticFixtureId: event.syntheticFixtureId,
        observedSha256: event.observedSha256,
        routeType: attempt.routeType,
        environment: attempt.environment,
        preparedBytesSha256: attempt.preparedBytesSha256,
        preparedBytesLength: attempt.preparedBytesLength,
        releaseEventId: attempt.releaseEventId,
        correctionLineageDigest: attempt.correctionLineageDigest,
        crgCodingStatus: attempt.crgCodingStatus,
        contractVersion: TRANSPORT_CONTRACT,
        externalTransactionId: null,
        transportAuthorized: false,
      },
    },
    tx,
  )
  await concurrencyProbe('claimsTransport.audited')
}

type Attempted = { event: NewTransportEvent | null }

// The bounded write loop shared by every step. The whole transaction (locks, owner reads, inserts, journal) runs on the
// separate writer login (implementation choice 1).
async function runWrite<T>(kind: WriteKind, targets: LockTargets, work: (tx: DbClient, attempted: Attempted) => Promise<T>, reconcile: (event: NewTransportEvent) => Promise<T | null>): Promise<TransportResultDetail<T>> {
  const deadline = Date.now() + LOCK_WAIT_BUDGET_MS
  for (let attempt = 1; ; ) {
    const attempted: Attempted = { event: null }
    try {
      const value = await transportWriter().$transaction(async (tx) => work(tx, attempted), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 10_000, timeout: 60_000 })
      // After the commit: a connection lost here leaves the client without an answer although the event is recorded.
      await concurrencyProbe(`claimsTransport.committed_${kind.toLowerCase()}`)
      return { ok: true, value }
    } catch (error) {
      if (error instanceof TransportRefusal) return fromRefusal(error)
      if (isLockUnavailable(error)) {
        if (Date.now() > deadline) return { ok: false, code: 'CLAIMS_TRANSPORT_CONFLICT', message: MESSAGES.CLAIMS_TRANSPORT_CONFLICT, check: 'LOCK_BUDGET' }
        await waitForLocks(targets)
        await jitter()
        continue
      }
      if (isRetryable(error)) {
        attempt += 1
        if (attempt <= MAX_ATTEMPTS) continue
        return { ok: false, code: 'CLAIMS_TRANSPORT_CONFLICT', message: MESSAGES.CLAIMS_TRANSPORT_CONFLICT, check: 'RETRIES' }
      }
      const guarded = guardAnswer(error, kind)
      if (guarded) return guarded.reason === undefined ? { ok: false, code: guarded.code, message: MESSAGES[guarded.code], check: 'DATABASE_GUARD' } : { ok: false, code: guarded.code, message: MESSAGES[guarded.code], reason: guarded.reason, check: 'DATABASE_GUARD' }
      if (isUnknownOutcome(error)) {
        const recorded = attempted.event ? await reconcile(attempted.event).catch(() => null) : null
        if (recorded !== null) return { ok: true, value: recorded }
        return { ok: false, code: 'CLAIMS_TRANSPORT_CONFLICT', message: MESSAGES.CLAIMS_TRANSPORT_CONFLICT, check: 'UNKNOWN_OUTCOME' }
      }
      throw error
    }
  }
}

// An unknown outcome: the exact attempted event (id, attempt, sequence, code, actor) is looked up on a fresh read. When
// it is recorded, its attempt is answered as recorded (no second write); otherwise the caller gets a 409.
async function reconcileEvent(event: NewTransportEvent): Promise<AttemptView | null> {
  return withReadSnapshot(undefined, async (tx) => ((await findExactTransportEvent(event, tx)) ? readViewById(event.attemptId, tx) : null))
}

// ---- PREPARE — CREATE_ATTEMPT only, never an invocation --------------------------------------------------------------

type PreparePlan = { intentId: string; targets: LockTargets }

// Phase A on the given reader: strict id and body, and the intent's Claim and frozen facility (A9.5's row never
// changes, so they are read before the locks and verified again under them). No lock, no write.
async function planPrepare(intentId: unknown, body: unknown, db: DbClient): Promise<TransportResultDetail<PreparePlan>> {
  const id = canonicalId(intentId)
  if (id === null) return { ok: false, code: 'VALIDATION_ERROR', message: MESSAGES.VALIDATION_ERROR, check: 'A2' }
  const request = validatePrepareBody(body)
  if (!request.ok) return { ok: false, code: 'VALIDATION_ERROR', message: request.message, check: 'A2' }
  const intent = await readIntent(id, db)
  if (!intent) return { ok: false, code: 'NOT_FOUND', message: MESSAGES.NOT_FOUND, check: 'A3' }
  return { ok: true, value: { intentId: id, targets: { claimId: intent.claimId, facilityId: intent.facilityId } } }
}

type PrepareDecision = { kind: 'REPLAY'; attempt: AttemptView } | { kind: 'NEW'; attempt: NewAttempt; event: NewTransportEvent }

// B3 on the caller's transaction, up to and not including the write. It reads only.
async function decidePrepare(plan: PreparePlan, actorUserId: string, tx: DbClient): Promise<PrepareDecision> {
  const intent = await readIntent(plan.intentId, tx)
  if (!intent) return refuse('NOT_FOUND')
  if (intent.claimId !== plan.targets.claimId || intent.facilityId !== plan.targets.facilityId) return refuse(INTEGRITY, 'INTENT_SCOPE')
  const membership = await findActorMembership(intent.organizationId, actorUserId, tx)
  if (!membership) return refuse('NOT_FOUND')

  // D01, T081 — one attempt per intent: an existing attempt is answered as it stands. No gate runs and nothing is written
  // (head developer decision, 2026-12-16); every gate is judged again before any BEGIN.
  const existing = await findAttemptByIntent(intent.intentId, tx)
  if (existing) return { kind: 'REPLAY', attempt: await readView(existing, tx) }

  const pins = pinsOfIntent(intent)
  const judged = await judge(pins, intent, 'PREPARE', tx)
  const attempt: NewAttempt = {
    id: randomUUID(),
    organizationId: pins.organizationId,
    facilityId: pins.facilityId,
    outboxIntentId: pins.outboxIntentId,
    claimId: pins.claimId,
    submissionId: pins.submissionId,
    routeType: pins.routeType,
    environment: pins.environment,
    profileVersionId: judged.profileVersionId,
    profileFingerprintSha256: judged.profileFingerprintSha256,
    payloadSha256: pins.payloadSha256,
    manifestSha256: pins.manifestSha256,
    packageSealSha256: pins.packageSealSha256,
    preparedBytesSha256: judged.preparedBytesSha256,
    preparedBytesLength: judged.preparedBytesLength,
    releaseEventId: pins.releaseEventId,
    correctionLineageDigest: pins.correctionLineageDigest,
    crgCodingStatus: judged.crgCodingStatus,
    recordedByUserId: actorUserId,
    recordedByMembershipId: membership.id,
    contractVersion: TRANSPORT_CONTRACT,
  }
  const event: NewTransportEvent = {
    id: randomUUID(),
    attemptId: attempt.id,
    organizationId: attempt.organizationId,
    facilityId: attempt.facilityId,
    sequence: 1,
    eventCode: 'CREATE_ATTEMPT',
    reasonCode: null,
    priorEventId: null,
    syntheticFixtureId: null,
    observedSha256: null,
    actorUserId,
    actorMembershipId: membership.id,
    contractVersion: TRANSPORT_CONTRACT,
  }
  return { kind: 'NEW', attempt, event }
}

export async function prepareSyntheticAttemptDetail(intentId: unknown, body: unknown, actorUserId: string): Promise<TransportResultDetail<PrepareAnswer>> {
  const planned = await planPrepare(intentId, body, prisma)
  if (!planned.ok) return planned
  const plan = planned.value
  return runWrite<PrepareAnswer>(
    'PREPARE',
    plan.targets,
    async (tx, attempted) => {
      await lockClaimThenFacility(plan.targets, tx)
      const decision = await decidePrepare(plan, actorUserId, tx)
      if (decision.kind === 'REPLAY') return { replayed: true, attempt: decision.attempt }
      attempted.event = decision.event
      await insertAttempt(decision.attempt, tx)
      await insertTransportEvent(decision.event, tx)
      await concurrencyProbe('claimsTransport.inserted_prepare')
      await journal(decision.attempt, decision.event, tx)
      return { replayed: false, attempt: await readViewById(decision.attempt.id, tx) }
    },
    async (event) => {
      const view = await reconcileEvent(event)
      return view ? { replayed: false, attempt: view } : null
    },
  )
}

export async function prepareSyntheticAttempt(intentId: unknown, body: unknown, actorUserId: string): Promise<TransportResult<PrepareAnswer>> {
  return strip(await prepareSyntheticAttemptDetail(intentId, body, actorUserId))
}

// ---- INVOKE — BEGIN committed, then the port once, then the outcome (D05) --------------------------------------------

type InvokePlan = { attemptId: string; request: InvocationRequest; targets: LockTargets }

async function planInvocation(attemptId: unknown, body: unknown, db: DbClient): Promise<TransportResultDetail<InvokePlan>> {
  const id = canonicalId(attemptId)
  if (id === null) return { ok: false, code: 'VALIDATION_ERROR', message: MESSAGES.VALIDATION_ERROR, check: 'A2' }
  const validated = validateInvocationBody(body)
  if (!validated.ok) return { ok: false, code: 'VALIDATION_ERROR', message: validated.message, check: 'A2' }
  const owner = await findAttemptById(id, db)
  if (!owner) return { ok: false, code: 'NOT_FOUND', message: MESSAGES.NOT_FOUND, check: 'A3' }
  return { ok: true, value: { attemptId: id, request: validated.value, targets: { claimId: owner.claimId, facilityId: owner.facilityId } } }
}

type Begun = { attempt: AttemptRecord; begin: NewTransportEvent; actorMembershipId: string; bytes: Buffer }

// T1 — the attempt's organization (404), the predecessor (409 PREDECESSOR_MISMATCH), legality (409 TRANSITION_REFUSED)
// and the eight Safeguard 1 items, all before BEGIN is written. A refusal writes nothing: no event, no journal entry, no
// invocation; the attempt stays PREPARED.
async function decideBegin(plan: InvokePlan, actorUserId: string, tx: DbClient): Promise<Begun> {
  const attempt = await findAttemptById(plan.attemptId, tx)
  if (!attempt) return refuse('NOT_FOUND')
  const membership = await findActorMembership(attempt.organizationId, actorUserId, tx)
  if (!membership) return refuse('NOT_FOUND')
  const reduced = reduceTransportAttempt(await findAttemptEvents(attempt.id, tx))
  if (!reduced.ok) return refuse(INTEGRITY, `HISTORY_${reduced.reason}`)
  if (plan.request.priorEventId !== reduced.lastEventId) return refuse('CLAIMS_TRANSPORT_PREDECESSOR_MISMATCH', 'PREDECESSOR')
  if (!admitsAttemptEvent(reduced, 'BEGIN_INVOCATION')) return refuse('CLAIMS_TRANSPORT_TRANSITION_REFUSED', 'NOT_PREPARED')
  const intent = await readIntent(attempt.outboxIntentId, tx)
  if (!intent) return refuse(INTEGRITY, 'INTENT_MISSING')
  const judged = await judge(pinsOfAttempt(attempt), intent, 'BEGIN', tx)
  const begin: NewTransportEvent = {
    id: randomUUID(),
    attemptId: attempt.id,
    organizationId: attempt.organizationId,
    facilityId: attempt.facilityId,
    sequence: reduced.lastSequence + 1,
    eventCode: 'BEGIN_INVOCATION',
    reasonCode: null,
    priorEventId: reduced.lastEventId,
    syntheticFixtureId: null,
    observedSha256: null,
    actorUserId,
    actorMembershipId: membership.id,
    contractVersion: TRANSPORT_CONTRACT,
  }
  return { attempt, begin, actorMembershipId: membership.id, bytes: judged.bytes }
}

// The port's answer as the attempt's next event: an exactly correlated observation (same fixture, this attempt, the
// expected digest) is RECORD_SYNTHETIC_OBSERVATION; anything else after BEGIN is referred to A9.8 and never read as
// NOT_SENT (T074–T076). Head developer decision, 2026-12-16.
function outcomeOf(result: InvocationResult, context: FrozenContext): { eventCode: 'RECORD_SYNTHETIC_OBSERVATION'; observedSha256: string } | { eventCode: 'REFER_TO_A9_8'; reasonCode: ReferReason } {
  switch (result.kind) {
    case 'SYNTHETIC_OBSERVED':
      return result.fixtureId === context.fixtureId && result.correlationId === context.attemptId && result.digest === observedDigestOf(context)
        ? { eventCode: 'RECORD_SYNTHETIC_OBSERVATION', observedSha256: result.digest }
        : { eventCode: 'REFER_TO_A9_8', reasonCode: 'CORRELATION_MISMATCH' }
    case 'OUTCOME_UNKNOWN':
      return { eventCode: 'REFER_TO_A9_8', reasonCode: 'SYNTHETIC_TIMEOUT' }
    case 'LOCAL_REFUSAL':
      return { eventCode: 'REFER_TO_A9_8', reasonCode: 'OUTCOME_NOT_RECORDED' }
  }
}

// T2 — the outcome follows exactly the BEGIN this request committed, in a transaction other than BEGIN's.
async function decideOutcome(begun: Begun, outcome: ReturnType<typeof outcomeOf>, fixtureId: string, tx: DbClient): Promise<NewTransportEvent> {
  const attempt = await findAttemptById(begun.attempt.id, tx)
  if (!attempt) return refuse(INTEGRITY, 'ATTEMPT_MISSING')
  const reduced = reduceTransportAttempt(await findAttemptEvents(attempt.id, tx))
  if (!reduced.ok) return refuse(INTEGRITY, `HISTORY_${reduced.reason}`)
  if (reduced.lastEventId !== begun.begin.id || reduced.state !== 'INVOCATION_UNKNOWN') return refuse('CLAIMS_TRANSPORT_CONFLICT', 'OUTCOME_PREDECESSOR')
  const observed = outcome.eventCode === 'RECORD_SYNTHETIC_OBSERVATION'
  return {
    id: randomUUID(),
    attemptId: attempt.id,
    organizationId: attempt.organizationId,
    facilityId: attempt.facilityId,
    sequence: reduced.lastSequence + 1,
    eventCode: outcome.eventCode,
    reasonCode: observed ? null : outcome.reasonCode,
    priorEventId: begun.begin.id,
    syntheticFixtureId: observed ? fixtureId : null,
    observedSha256: observed ? outcome.observedSha256 : null,
    actorUserId: begun.begin.actorUserId,
    actorMembershipId: begun.actorMembershipId,
    contractVersion: TRANSPORT_CONTRACT,
  }
}

export async function invokeSyntheticAttemptDetail(attemptId: unknown, body: unknown, actorUserId: string): Promise<TransportResultDetail<InvocationAnswer>> {
  const planned = await planInvocation(attemptId, body, prisma)
  if (!planned.ok) return planned
  const plan = planned.value

  // T1 — BEGIN_INVOCATION, committed before anything is invoked (T071).
  const begun = await runWrite<Begun>(
    'BEGIN',
    plan.targets,
    async (tx, attempted) => {
      await lockClaimThenFacility(plan.targets, tx)
      const decision = await decideBegin(plan, actorUserId, tx)
      attempted.event = decision.begin
      await insertTransportEvent(decision.begin, tx)
      await concurrencyProbe('claimsTransport.inserted_begin')
      await journal(decision.attempt, decision.begin, tx)
      return decision
    },
    // A BEGIN whose commit outcome is unknown is never followed by an invocation: the request ends with a 409 and the
    // attempt is read as it stands (PREPARED or INVOCATION_UNKNOWN), for A9.8.
    async () => null,
  )
  if (!begun.ok) return begun
  const { attempt, bytes } = begun.value

  // The in-process port, once. It receives only the exact A6.7 frozen bytes re-read in T1 (change 2.1).
  const context: FrozenContext = { attemptId: attempt.id, submissionId: attempt.submissionId, preparedBytesSha256: attempt.preparedBytesSha256, preparedBytesLength: attempt.preparedBytesLength, fixtureId: plan.request.fixtureId }
  const port = transportPortFor(attempt.routeType, attempt.environment)
  let result: InvocationResult
  try {
    await concurrencyProbe('claimsTransport.before_invoke')
    result = port ? await port.invokeSynthetic(new Uint8Array(bytes), context) : { kind: 'LOCAL_REFUSAL', reason: 'VALIDATION' }
  } catch {
    // SYN-ABORT-AFTER-BEGIN-1 or any stop after BEGIN: nothing more is appended; the attempt stays INVOCATION_UNKNOWN
    // for A9.8 (T077). Head developer decision, 2026-12-16: answered as the attempt stands.
    return { ok: true, value: { attempt: await withReadSnapshot(undefined, (tx) => readViewById(attempt.id, tx)) } }
  }
  const outcome = outcomeOf(result, context)
  await concurrencyProbe('claimsTransport.before_outcome')

  // T2 — the outcome, in its own transaction. If it cannot be recorded, nothing is retried by A9.6 beyond the bounded
  // write loop: the attempt stays INVOCATION_UNKNOWN (T078) and the request answers 409.
  return runWrite<InvocationAnswer>(
    'OUTCOME',
    plan.targets,
    async (tx, attempted) => {
      await lockClaimThenFacility(plan.targets, tx)
      const event = await decideOutcome(begun.value, outcome, plan.request.fixtureId, tx)
      attempted.event = event
      await insertTransportEvent(event, tx)
      await concurrencyProbe('claimsTransport.inserted_outcome')
      await journal(attempt, event, tx)
      return { attempt: await readViewById(attempt.id, tx) }
    },
    async (event) => {
      const view = await reconcileEvent(event)
      return view ? { attempt: view } : null
    },
  )
}

export async function invokeSyntheticAttempt(attemptId: unknown, body: unknown, actorUserId: string): Promise<TransportResult<InvocationAnswer>> {
  return strip(await invokeSyntheticAttemptDetail(attemptId, body, actorUserId))
}

// ---- read-only evaluations ----------------------------------------------------------------------------------------

// The exact decisions of the two writes, on the CALLER's transaction, with no lock, no write and no invocation. They let
// an owner state that no route can produce (planted inside a transaction that is always rolled back) be judged by the
// same code that judges a real request. A refusal carries the same code, reason and internal check.
export type PrepareEvaluation = { kind: 'REPLAY' | 'NEW'; attemptId: string | null; preparedBytesSha256: string; preparedBytesLength: number; crgCodingStatus: CrgCodingStatus }
export async function evaluatePrepareOf(intentId: unknown, body: unknown, actorUserId: string, tx: DbClient): Promise<TransportResultDetail<PrepareEvaluation>> {
  const planned = await planPrepare(intentId, body, tx)
  if (!planned.ok) return planned
  try {
    const decision = await decidePrepare(planned.value, actorUserId, tx)
    return decision.kind === 'REPLAY'
      ? { ok: true, value: { kind: 'REPLAY', attemptId: decision.attempt.attemptId, preparedBytesSha256: decision.attempt.preparedBytesSha256, preparedBytesLength: decision.attempt.preparedBytesLength, crgCodingStatus: decision.attempt.crgCodingStatus } }
      : { ok: true, value: { kind: 'NEW', attemptId: null, preparedBytesSha256: decision.attempt.preparedBytesSha256, preparedBytesLength: decision.attempt.preparedBytesLength, crgCodingStatus: decision.attempt.crgCodingStatus as CrgCodingStatus } }
  } catch (error) {
    if (error instanceof TransportRefusal) return fromRefusal(error)
    throw error
  }
}

export type BeginEvaluation = { sequence: number; priorEventId: string; preparedBytesLength: number }
export async function evaluateInvocationOf(attemptId: unknown, body: unknown, actorUserId: string, tx: DbClient): Promise<TransportResultDetail<BeginEvaluation>> {
  const planned = await planInvocation(attemptId, body, tx)
  if (!planned.ok) return planned
  try {
    const begun = await decideBegin(planned.value, actorUserId, tx)
    return { ok: true, value: { sequence: begun.begin.sequence, priorEventId: begun.begin.priorEventId as string, preparedBytesLength: begun.bytes.byteLength } }
  } catch (error) {
    if (error instanceof TransportRefusal) return fromRefusal(error)
    throw error
  }
}

// ---- reads (§06, D07) ----------------------------------------------------------------------------------------------

async function readOrRefuse<T>(run: () => Promise<T>): Promise<TransportResult<T>> {
  try {
    return { ok: true, value: await run() }
  } catch (error) {
    if (error instanceof TransportRefusal) return { ok: false, code: error.code, message: error.message }
    throw error
  }
}

// D07 — the internal reader for A9.7 and A9.8, on the CALLER's transaction, read-only: the attempt identity and its event
// history. No bytes, no external transaction id, no acknowledgement and no retry ownership.
export async function getTransportAttemptOf(attemptId: unknown, tx: DbClient): Promise<TransportResult<AttemptView>> {
  const id = canonicalId(attemptId)
  if (id === null) return { ok: false, code: 'NOT_FOUND', message: MESSAGES.NOT_FOUND }
  return readOrRefuse(async () => {
    const attempt = await findAttemptById(id, tx)
    if (!attempt) return refuse('NOT_FOUND')
    return readView(attempt, tx)
  })
}

// The public read, from one READ ONLY snapshot: no lock, no journal, no network.
export async function getTransportAttempt(attemptId: unknown): Promise<TransportResult<AttemptView>> {
  return withReadSnapshot(undefined, (tx) => getTransportAttemptOf(attemptId, tx))
}

// The organization of an A9.5 intent, for the prepare route's membership check, through A9.5's own pinned reader on one
// READ ONLY snapshot. A missing intent, or one A9.5 refuses, has no organization (the route answers the identical 404).
export async function organizationOfIntent(intentId: unknown): Promise<string | null> {
  const id = canonicalId(intentId)
  if (id === null) return null
  return withReadSnapshot(undefined, async (tx) => (await readIntent(id, tx))?.organizationId ?? null)
}
