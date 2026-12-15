// A9.5 — Durable Outbox: Dispatch Governance & Immutable Route Binding (contract A9-OUTBOX-INTENT-1, packet v3).
//
// A9.5 records one governed, duplicate-safe INTERNAL dispatch intent for one exact A6.7 frozen submission on one
// registered route and environment. It is not a deliverable claim payload. It never contacts a payer or regulator,
// dispatches or serializes bytes, schedules a worker, retries a delivery, or asserts receipt, acceptance or payment.
//
// FENCE: Frozen ≠ released. Released ≠ queued. Queued ≠ sent. Sent ≠ received. Received ≠ accepted or paid.
//
// The disposition and the hold kind are derived from the ordered events by one pure reducer; nothing stores them.
// STAGED_SYNTHETIC is the RECORDED internal disposition of its event, never permission to send and never current
// execution eligibility (K3): A9.6 must revalidate every owner fact itself. transportAuthorized is the literal false on
// every output.

import type { Environment, RouteType } from '../claims-exchange-profile/claims-exchange-profile.types.ts'

export type { Environment, RouteType }

export const OUTBOX_CONTRACT = 'A9-OUTBOX-INTENT-1' as const
export const LINEAGE_ALGORITHM = 'A9-OUTBOX-LINEAGE-1' as const
// D7b (K1, Q21) — the only database login that may insert into the two outbox tables. It is provisioned by the
// database administrator (Q22) with its own credential, which only the A9.5 write path holds; no other role is a member
// of it, so the application login can never assume it.
export const OUTBOX_WRITER_ROLE = 'sbn_claims_outbox_writer' as const

export const intentKinds = ['CLAIM_SUBMISSION'] as const
export type IntentKind = (typeof intentKinds)[number]

export const outboxEventCodes = ['REGISTER_INTENT', 'PLACE_INTERNAL_HOLD', 'CLEAR_INTERNAL_HOLD', 'CANCEL_INTENT'] as const
export type OutboxEventCode = (typeof outboxEventCodes)[number]

export const outboxDispositions = ['STAGED_SYNTHETIC', 'HELD', 'CANCELLED'] as const
export type OutboxDisposition = (typeof outboxDispositions)[number]

export const holdKinds = ['SYSTEM', 'HUMAN'] as const
export type HoldKind = (typeof holdKinds)[number]

// D2 — system reasons are set only by a registration; human reasons only by PLACE_INTERNAL_HOLD.
export const systemHoldReasons = ['EXTERNAL_CONFORMANCE_PENDING', 'RIGHTS_NOT_ESTABLISHED', 'PROFILE_UNUSABLE'] as const
export type SystemHoldReason = (typeof systemHoldReasons)[number]
export const humanHoldReasons = ['RELEASE_CHANGED', 'CORRECTION_REVIEW', 'SECURITY_REVIEW'] as const
export type HumanHoldReason = (typeof humanHoldReasons)[number]
export const cancelReasons = ['REQUEST_WITHDRAWN', 'SUPERSEDED_BY_CORRECTION', 'GOVERNANCE_DIRECTION'] as const
export type CancelReason = (typeof cancelReasons)[number]

// D5a — the nine frozen scope checks. Internal only: a check id is never sent to a client.
export const scopeChecks = ['SC1', 'SC2', 'SC3', 'SC4', 'SC5', 'SC6', 'SC7', 'SC8', 'SC9'] as const
export type ScopeCheck = (typeof scopeChecks)[number]

export const TRANSPORT_AUTHORITY = 'NOT_GRANTED' as const

export const REGISTER_PERMISSION = 'claimsOutbox.register' as const
export const GOVERN_PERMISSION = 'claimsOutbox.govern' as const
export const READ_PERMISSION = 'claimsOutbox.read' as const

// §5 — the validated requests. The submission and the intent come from the path; actor, membership, sequence, time,
// digests and every fact come from the server.
export type IntentRequest = { routeType: RouteType; environment: Environment }
export type EventRequest =
  | { priorEventId: string; eventCode: 'PLACE_INTERNAL_HOLD'; reasonCode: HumanHoldReason }
  | { priorEventId: string; eventCode: 'CLEAR_INTERNAL_HOLD'; reasonCode: null }
  | { priorEventId: string; eventCode: 'CANCEL_INTENT'; reasonCode: CancelReason }

// §5 — the pure reducer's answer: the only source of disposition and hold kind.
export type ReductionFailure = 'EMPTY' | 'GAP' | 'PREDECESSOR' | 'UNKNOWN_EVENT' | 'ILLEGAL_TRANSITION' | 'REASON'
export type ReducedIntent =
  | {
      ok: true
      registeredDisposition: 'STAGED_SYNTHETIC' | 'HELD'
      disposition: OutboxDisposition
      holdKind: HoldKind | null
      holdReason: string | null
      latestEventId: string
      lastSequence: number
    }
  | { ok: false; reason: ReductionFailure }

export type OutboxEventView = {
  eventId: string
  sequence: number
  eventCode: OutboxEventCode
  reasonCode: string | null
  priorEventId: string | null
  actorUserId: string
  recordedAt: string
}

export type OutboxIntentView = {
  contractVersion: typeof OUTBOX_CONTRACT
  intentId: string
  intentKind: IntentKind
  submissionId: string
  claimId: string
  organizationId: string
  facilityId: string // the FROZEN header facility (C2)
  facilityRegulatoryProfileId: string // the FROZEN header regulatory profile (C2)
  routeType: RouteType
  environment: Environment
  profileVersionId: string | null
  profileFingerprintSha256: string | null
  payloadSha256: string // identity only, never a payload (C5)
  manifestSha256: string
  packageSealSha256: string
  releaseEventId: string
  releaseLastSequence: number
  correctionLineageDigest: string
  registeredDisposition: 'STAGED_SYNTHETIC' | 'HELD'
  disposition: OutboxDisposition // the RECORDED internal disposition; never current execution eligibility (K3)
  holdKind: HoldKind | null
  holdReason: string | null
  latestEventId: string
  lastSequence: number
  events: OutboxEventView[]
  transportAuthorized: false // literal, every output (C5)
  evaluatedAt: string
}

// The exact key set of OutboxIntentView, in interface order (T098).
export const INTENT_VIEW_KEYS = [
  'contractVersion',
  'intentId',
  'intentKind',
  'submissionId',
  'claimId',
  'organizationId',
  'facilityId',
  'facilityRegulatoryProfileId',
  'routeType',
  'environment',
  'profileVersionId',
  'profileFingerprintSha256',
  'payloadSha256',
  'manifestSha256',
  'packageSealSha256',
  'releaseEventId',
  'releaseLastSequence',
  'correctionLineageDigest',
  'registeredDisposition',
  'disposition',
  'holdKind',
  'holdReason',
  'latestEventId',
  'lastSequence',
  'events',
  'transportAuthorized',
  'evaluatedAt',
] as const satisfies readonly (keyof OutboxIntentView)[]

export type RegisterAnswer = { replayed: boolean; intent: OutboxIntentView } // 201 new, 200 replay
export type IntentListView = { items: OutboxIntentView[] }
// No claim bytes, mapped bytes, output digest, schema package, patient/member/payer value, external identifier value or
// reference value in any DTO, reader result or journal entry.

// D11 — refusals. Every code is an existing or A9.5-registered API error code.
export type OutboxErrorCode =
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'CLAIMS_EXCHANGE_OUTBOX_NOT_RELEASED'
  | 'CLAIMS_EXCHANGE_OUTBOX_CORRECTION_CONFLICT'
  | 'CLAIMS_EXCHANGE_OUTBOX_KEY_CONFLICT'
  | 'CLAIMS_EXCHANGE_OUTBOX_TRANSITION_REFUSED'
  | 'CLAIMS_EXCHANGE_OUTBOX_PREDECESSOR_MISMATCH'
  | 'CLAIMS_EXCHANGE_OUTBOX_CONFLICT'
  | 'CLAIMS_EXCHANGE_OUTBOX_INTEGRITY'

export type OutboxResult<T> = { ok: true; value: T } | { ok: false; code: OutboxErrorCode; message: string }

// The refused check (internal only; never sent to a client; the acceptance suite reads it, as A9.2 does with K1–K11).
export type OutboxResultDetail<T> = { ok: true; value: T } | { ok: false; code: OutboxErrorCode; message: string; check: string | null }

// §7, §8 — fixed messages: no database text, no identifier, no echo of the request.
export const MESSAGES: Readonly<Record<OutboxErrorCode, string>> = {
  VALIDATION_ERROR: 'invalid outbox request',
  NOT_FOUND: 'resource not found',
  FORBIDDEN: 'permission denied',
  CLAIMS_EXCHANGE_OUTBOX_NOT_RELEASED: 'the frozen submission is not internally release eligible; nothing was recorded',
  CLAIMS_EXCHANGE_OUTBOX_CORRECTION_CONFLICT: 'the frozen submission has been corrected; nothing was recorded',
  CLAIMS_EXCHANGE_OUTBOX_KEY_CONFLICT: 'an intent already exists for this submission, route and environment and this request is not its exact replay; nothing was recorded',
  CLAIMS_EXCHANGE_OUTBOX_TRANSITION_REFUSED: 'the internal event is not a legal next step for this intent; nothing was recorded',
  CLAIMS_EXCHANGE_OUTBOX_PREDECESSOR_MISMATCH: "the named prior event is not the intent's latest event; nothing was recorded",
  CLAIMS_EXCHANGE_OUTBOX_CONFLICT: 'the request could not be recorded safely; read the intent before trying again',
  CLAIMS_EXCHANGE_OUTBOX_INTEGRITY: 'the source, scope or stored history is inconsistent; nothing was recorded or derived',
}
