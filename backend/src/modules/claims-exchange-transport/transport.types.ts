// A9.6 — Transport Attempt & External Transaction Binding (contract A9-TRANSPORT-ATTEMPT-1).
//
// A9.6 binds one exact A9.5 durable outbox intent to one immutable, uniquely identifiable INTERNAL execution attempt and
// its event trail, using a deterministic IN-PROCESS synthetic port only. It never opens a network connection, holds a
// credential, records an external transaction id, acknowledgement or payer result, or retries.
//
// FENCE: Frozen ≠ released ≠ staged ≠ attempted ≠ accepted. A synthetic observation proves only that an in-process
// fixture answered. It never proves that a payer received, accepted, processed or paid a claim.
//
// The state is derived from the ordered events by one pure reducer; nothing stores it. transportAuthorized is the
// literal false, externalTransactionId the literal null and externalReceiptStatus the literal NOT_ESTABLISHED on every
// output.

import type { Environment, RouteType } from '../claims-exchange-profile/claims-exchange-profile.types.ts'

export const TRANSPORT_CONTRACT = 'A9-TRANSPORT-ATTEMPT-1' as const
// Implementation choice 1 — the only database login that may insert into the two transport tables. It is provisioned
// by the database administrator with its own credential, which only the A9.6 write path holds; no other role is a
// member of it, so the application login can never assume it. The A9.5 writer is not reused.
export const TRANSPORT_WRITER_ROLE = 'sbn_claims_transport_writer' as const

// The only route and environment A9.6 may attempt (D03). Dubai SANDBOX and PRODUCTION are never selected.
export const SYNTHETIC_ROUTE_TYPE = 'CONTROLLED_SYNTHETIC' as const satisfies RouteType
export const SYNTHETIC_ENVIRONMENT = 'SYNTHETIC' as const satisfies Environment

export const transportEventCodes = ['CREATE_ATTEMPT', 'BEGIN_INVOCATION', 'RECORD_SYNTHETIC_OBSERVATION', 'ABANDON_BEFORE_START', 'REFER_TO_A9_8'] as const
export type TransportEventCode = (typeof transportEventCodes)[number]

export const attemptStates = ['PREPARED', 'INVOCATION_UNKNOWN', 'SYNTHETIC_OBSERVED', 'ABANDONED_PRE_START', 'REFERRED_UNRESOLVED'] as const
export type AttemptState = (typeof attemptStates)[number]
export const terminalStates = ['SYNTHETIC_OBSERVED', 'ABANDONED_PRE_START', 'REFERRED_UNRESOLVED'] as const satisfies readonly AttemptState[]

// Implementation choice 7 — the exact reason vocabulary. Every other event carries no reason.
export const abandonReasons = ['REQUEST_WITHDRAWN', 'OWNER_STATE_CHANGED', 'GOVERNANCE_DIRECTION'] as const
export type AbandonReason = (typeof abandonReasons)[number]
export const referReasons = ['SYNTHETIC_TIMEOUT', 'CORRELATION_MISMATCH', 'OUTCOME_NOT_RECORDED'] as const
export type ReferReason = (typeof referReasons)[number]

// Implementation choice 7 — the fixed in-process fixtures, chosen by id. They hold no patient, member or payer value.
export const syntheticFixtureIds = ['SYN-OBSERVED-1', 'SYN-TIMEOUT-1', 'SYN-WRONG-CORRELATION-1', 'SYN-ABORT-AFTER-BEGIN-1'] as const
export type SyntheticFixtureId = (typeof syntheticFixtureIds)[number]

// The CRG coding status pinned when the attempt is prepared (Safeguard 1, item 7). A9.6's own names for CRG-01's two
// statuses; an unverified historical status is recorded as such and never promoted.
export const crgCodingStatuses = ['VERIFIED_AS_RECORDED', 'LEGACY_UNVERIFIED'] as const
export type CrgCodingStatus = (typeof crgCodingStatuses)[number]

export const EXTERNAL_RECEIPT_STATUS = 'NOT_ESTABLISHED' as const

export const PREPARE_PERMISSION = 'claimsTransport.prepare' as const
export const SIMULATE_PERMISSION = 'claimsTransport.simulate' as const
export const READ_PERMISSION = 'claimsTransport.read' as const

// §5 — the validated invocation request. The attempt comes from the path; actor, membership, sequence, time, digests
// and every owner fact come from the server.
export type InvocationRequest = { priorEventId: string; fixtureId: SyntheticFixtureId }

// §02 — the in-process port. Deliberately NO invokeLive(), send(), endpoint, credentials or URL.
export type FrozenContext = {
  attemptId: string
  submissionId: string
  preparedBytesSha256: string
  preparedBytesLength: number
  fixtureId: SyntheticFixtureId
}
export type InvocationResult =
  | { kind: 'SYNTHETIC_OBSERVED'; fixtureId: SyntheticFixtureId; correlationId: string; digest: string }
  | { kind: 'LOCAL_REFUSAL'; reason: 'VALIDATION' | 'CANCELLED' }
  | { kind: 'OUTCOME_UNKNOWN' } // never retried here
export interface TransportPort {
  readonly contractVersion: typeof TRANSPORT_CONTRACT
  invokeSynthetic(bytes: Uint8Array, context: FrozenContext): Promise<InvocationResult>
}

// §03 — the pure reducer's answer: the only source of the state.
export type ReductionFailure = 'EMPTY' | 'GAP' | 'PREDECESSOR' | 'UNKNOWN_EVENT' | 'ILLEGAL_TRANSITION' | 'REASON' | 'FIXTURE_FIELDS'
export type ReducedAttempt =
  | { ok: true; state: AttemptState; reasonCode: string | null; syntheticFixtureId: string | null; observedSha256: string | null; lastEventId: string; lastSequence: number }
  | { ok: false; reason: ReductionFailure }

export type TransportEventView = {
  eventId: string
  sequence: number
  eventCode: TransportEventCode
  reasonCode: string | null
  priorEventId: string | null
  syntheticFixtureId: string | null
  observedSha256: string | null
  actorUserId: string
  recordedAt: string
}

// §06 AttemptRead, with the pinned identity A9.7 and A9.8 need. Metadata and digests only.
export type AttemptView = {
  contractVersion: typeof TRANSPORT_CONTRACT
  attemptId: string
  outboxIntentId: string
  submissionId: string
  claimId: string
  organizationId: string
  facilityId: string
  routeType: typeof SYNTHETIC_ROUTE_TYPE
  environment: typeof SYNTHETIC_ENVIRONMENT
  profileVersionId: string
  profileFingerprintSha256: string
  payloadSha256: string
  manifestSha256: string
  packageSealSha256: string
  preparedBytesSha256: string
  preparedBytesLength: number
  releaseEventId: string
  correctionLineageDigest: string
  crgCodingStatus: CrgCodingStatus
  mappingContract: null // change 2.1: no mapping identity on this route
  mappingDigest: null
  state: AttemptState
  lastEventId: string
  lastSequence: number
  events: TransportEventView[]
  preparedAt: string
  externalTransactionId: null
  externalReceiptStatus: typeof EXTERNAL_RECEIPT_STATUS
  transportAuthorized: false
  evaluatedAt: string
}

// The exact key set of AttemptView, in interface order (T096, T098).
export const ATTEMPT_VIEW_KEYS = [
  'contractVersion',
  'attemptId',
  'outboxIntentId',
  'submissionId',
  'claimId',
  'organizationId',
  'facilityId',
  'routeType',
  'environment',
  'profileVersionId',
  'profileFingerprintSha256',
  'payloadSha256',
  'manifestSha256',
  'packageSealSha256',
  'preparedBytesSha256',
  'preparedBytesLength',
  'releaseEventId',
  'correctionLineageDigest',
  'crgCodingStatus',
  'mappingContract',
  'mappingDigest',
  'state',
  'lastEventId',
  'lastSequence',
  'events',
  'preparedAt',
  'externalTransactionId',
  'externalReceiptStatus',
  'transportAuthorized',
  'evaluatedAt',
] as const satisfies readonly (keyof AttemptView)[]

export type PrepareAnswer = { replayed: boolean; attempt: AttemptView } // 201 new, 200 replay
export type InvocationAnswer = { attempt: AttemptView } // the attempt as it stands after the request

// No claim bytes, payload value, patient/member/payer value, endpoint, credential, external identifier or XML in any
// DTO, reader result or journal entry.

// The refusal reasons of CLAIMS_TRANSPORT_NOT_ELIGIBLE: one per failed check (Safeguard 1 items and the prepare gates).
export const notEligibleReasons = [
  'ROUTE_NOT_SYNTHETIC',
  'INTENT_NOT_STAGED',
  'NOT_RELEASE_ELIGIBLE',
  'RELEASE_CHANGED',
  'CORRECTION_CHANGED',
  'FROZEN_BYTES_CHANGED',
  'SEAL_CHANGED',
  'CODING_STATUS_CHANGED',
  'ROUTE_NOT_CANDIDATE',
  'PROFILE_CHANGED',
  'UNSUPPORTED_PAYLOAD_VERSION',
] as const
export type NotEligibleReason = (typeof notEligibleReasons)[number]

export type TransportErrorCode =
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'CLAIMS_TRANSPORT_NOT_ELIGIBLE'
  | 'CLAIMS_TRANSPORT_PREDECESSOR_MISMATCH'
  | 'CLAIMS_TRANSPORT_TRANSITION_REFUSED'
  | 'CLAIMS_TRANSPORT_CONFLICT'
  | 'CLAIMS_TRANSPORT_INTEGRITY'

export type TransportResult<T> = { ok: true; value: T } | { ok: false; code: TransportErrorCode; message: string; reason?: NotEligibleReason }

// Fixed messages: no database text, no identifier, no echo of the request.
export const MESSAGES: Readonly<Record<TransportErrorCode, string>> = {
  VALIDATION_ERROR: 'invalid transport attempt request',
  NOT_FOUND: 'resource not found',
  FORBIDDEN: 'permission denied',
  CLAIMS_TRANSPORT_NOT_ELIGIBLE: 'a current owner fact does not allow this attempt step; nothing was recorded or invoked',
  CLAIMS_TRANSPORT_PREDECESSOR_MISMATCH: "the named prior event is not the attempt's latest event; nothing was recorded or invoked",
  CLAIMS_TRANSPORT_TRANSITION_REFUSED: 'the step is not a legal next step for this attempt; nothing was recorded or invoked',
  CLAIMS_TRANSPORT_CONFLICT: 'the request could not be recorded safely; read the attempt before trying again',
  CLAIMS_TRANSPORT_INTEGRITY: 'the source, scope or stored history is inconsistent; nothing was recorded or derived',
}
