// A9.8 — Retry, Unknown Outcome & Exchange Reconciliation (contract A9-RECONCILIATION-1).
//
// A9.8 records one controlled investigation of an uncertain synthetic transport effect: one case for one exact A9.6
// attempt, an ordered append-only event history and a SHA-256 checkpoint of the owners' facts at each event. It never
// resends, never creates a second attempt, and never concludes that anything was sent, not sent, received, accepted,
// denied or paid.
//
// FENCE: a committed BEGIN_INVOCATION means the effect cannot be disproved. A timeout is not evidence of non-delivery.
// CLOSED_UNRESOLVED is an administrative state only.
//
// The case state is derived from the ordered events by one pure reducer; nothing stores it. retryAuthorized is the
// literal false, and externalOutcome, payerDecision and paymentStatus the literal NOT_ESTABLISHED, on every output.

import type { Environment, RouteType } from '../claims-exchange-profile/claims-exchange-profile.types.ts'

export const RECON_CONTRACT = 'A9-RECONCILIATION-1' as const
export const SNAPSHOT_DOMAIN = 'A9-RECON-SNAPSHOT-1' as const
// C3 — the only database login that may insert into the two reconciliation tables. It is provisioned by the database
// administrator with its own credential, which only the A9.8 write path holds. The A9.5–A9.7 writers are not reused.
export const RECONCILIATION_WRITER_ROLE = 'sbn_claims_reconciliation_writer' as const

export const SYNTHETIC_ROUTE_TYPE = 'CONTROLLED_SYNTHETIC' as const satisfies RouteType
export const SYNTHETIC_ENVIRONMENT = 'SYNTHETIC' as const satisfies Environment

export const NOT_ESTABLISHED = 'NOT_ESTABLISHED' as const

export const caseEventCodes = ['OPEN_CASE', 'RECORD_SNAPSHOT', 'PLACE_HUMAN_HOLD', 'RELEASE_HUMAN_HOLD', 'CLOSE_UNRESOLVED', 'REOPEN_NEW_EVIDENCE'] as const
export type CaseEventCode = (typeof caseEventCodes)[number]
export const caseStates = ['OPEN', 'HUMAN_HOLD', 'CLOSED_UNRESOLVED'] as const
export type CaseState = (typeof caseStates)[number]

// §03 — the controlled reason families. Every other event carries no reason.
export const openReasons = ['INVOCATION_UNKNOWN', 'REFERRED_UNRESOLVED', 'MIXED_SYNTHETIC_SIGNALS'] as const
export type OpenReason = (typeof openReasons)[number]
export const holdReasons = ['SOURCE_CONFLICT', 'PENDING_INVESTIGATION', 'OPERATOR_DIRECTION'] as const
export type HoldReason = (typeof holdReasons)[number]
export const closeReasons = ['NO_EXTERNAL_PROOF', 'PENDING_FUTURE_PROVIDER_CHECK', 'OPERATOR_DIRECTION'] as const
export type CloseReason = (typeof closeReasons)[number]

// C1 — the attempt classes, judged on known signals. BOUND but unmapped evidence alone is its own class and is never
// shown as NO_BOUND_SIGNAL.
export const evidenceCategories = ['NO_BOUND_SIGNAL', 'UNMAPPED_BOUND_ONLY', 'ONE_BOUND_SIGNAL', 'MULTIPLE_BOUND_SIGNALS', 'MIXED_BOUND_SIGNALS'] as const
export type EvidenceCategory = (typeof evidenceCategories)[number]

// C2 — the complete checkpoint is read in pages of exactly this size, up to this many pages (10,000 BOUND records).
export const CHECKPOINT_PAGE_LIMIT = 100
export const MAX_CHECKPOINT_PAGES = 100
export const MAX_CHECKPOINT_RECORDS = CHECKPOINT_PAGE_LIMIT * MAX_CHECKPOINT_PAGES

export const QUEUE_DEFAULT_LIMIT = 50
export const QUEUE_MAX_LIMIT = 100

export const OPEN_PERMISSION = 'claimsReconciliation.open' as const
export const RECORD_PERMISSION = 'claimsReconciliation.record' as const
export const READ_PERMISSION = 'claimsReconciliation.read' as const

// §07 — the validated event request. The case comes from the path; actor, membership, sequence, time, digest, counts and
// every owner fact come from the server. OPEN_CASE is never a request: opening derives it.
export type EventRequest =
  | { priorEventId: string; eventCode: 'RECORD_SNAPSHOT' | 'RELEASE_HUMAN_HOLD' | 'REOPEN_NEW_EVIDENCE'; reasonCode: null }
  | { priorEventId: string; eventCode: 'PLACE_HUMAN_HOLD'; reasonCode: HoldReason }
  | { priorEventId: string; eventCode: 'CLOSE_UNRESOLVED'; reasonCode: CloseReason }

export type EvidenceCounts = { boundSignalCount: number; knownSignalCount: number; unmappedBoundCount: number }

// The owners' facts of one attempt at one instant, by digest. Never the evidence itself.
export type Checkpoint = EvidenceCounts & {
  snapshotSha256: string
  evidenceCategory: EvidenceCategory
  sourceAttemptEventId: string
  sourceAttemptSequence: number
}

export type CaseEventView = {
  eventId: string
  sequence: number
  eventCode: CaseEventCode
  reasonCode: string | null
  priorEventId: string | null
  sourceSnapshotSha256: string
  sourceAttemptEventId: string
  sourceAttemptSequence: number
  boundSignalCount: number
  unmappedBoundCount: number
  actorUserId: string
  recordedAt: string
}

// §07 — sourceSnapshotSha256 is the latest RECORDED checkpoint. The category and the counts describe the CURRENT one, and
// evidenceChanged compares the two. No raw signal name, envelope byte or payer text.
export type ReconciliationView = {
  contractVersion: typeof RECON_CONTRACT
  caseId: string
  attemptId: string
  outboxIntentId: string
  submissionId: string
  claimId: string
  organizationId: string
  facilityId: string
  routeType: typeof SYNTHETIC_ROUTE_TYPE
  environment: typeof SYNTHETIC_ENVIRONMENT
  caseState: CaseState
  openReason: OpenReason
  evidenceCategory: EvidenceCategory
  boundSignalCount: number
  knownSignalCount: number
  unmappedBoundCount: number
  sourceSnapshotSha256: string
  evidenceChanged: boolean
  lastEventId: string
  lastSequence: number
  events: CaseEventView[]
  openedAt: string
  retryAuthorized: false
  externalOutcome: typeof NOT_ESTABLISHED
  payerDecision: typeof NOT_ESTABLISHED
  paymentStatus: typeof NOT_ESTABLISHED
  evaluatedAt: string
}

// The exact key set of ReconciliationView, in interface order (T103).
export const RECONCILIATION_VIEW_KEYS = [
  'contractVersion',
  'caseId',
  'attemptId',
  'outboxIntentId',
  'submissionId',
  'claimId',
  'organizationId',
  'facilityId',
  'routeType',
  'environment',
  'caseState',
  'openReason',
  'evidenceCategory',
  'boundSignalCount',
  'knownSignalCount',
  'unmappedBoundCount',
  'sourceSnapshotSha256',
  'evidenceChanged',
  'lastEventId',
  'lastSequence',
  'events',
  'openedAt',
  'retryAuthorized',
  'externalOutcome',
  'payerDecision',
  'paymentStatus',
  'evaluatedAt',
] as const satisfies readonly (keyof ReconciliationView)[]

export type OpenAnswer = { replayed: boolean; case: ReconciliationView } // 201 new, 200 the attempt's existing case
export type EventAnswer = { replayed: boolean; case: ReconciliationView } // 201 a new event, 200 an unchanged checkpoint

// One case of the facility queue: its derived state and latest recorded checkpoint. evidenceChanged is answered by the
// case read only.
export type QueueItem = {
  caseId: string
  attemptId: string
  outboxIntentId: string
  caseState: CaseState
  openReason: OpenReason
  sourceSnapshotSha256: string
  boundSignalCount: number
  unmappedBoundCount: number
  lastEventId: string
  lastSequence: number
  openedAt: string
  retryAuthorized: false
  externalOutcome: typeof NOT_ESTABLISHED
}

// The facility's QUARANTINED evidence, counted separately and never attached to an attempt. When the facility holds more
// evidence than the bound, no count is given: a partial count is never shown as a total.
export type QuarantineCounts = { complete: true; total: number; byReason: Record<string, number> } | { complete: false; total: null; byReason: null }

export type QueueView = { facilityId: string; items: QueueItem[]; nextCursor: string | null; quarantinedEvidence: QuarantineCounts; evaluatedAt: string }
export type QueuePage = { after: { openedAt: string; id: string } | null; limit: number }

export type ReconErrorCode =
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'CLAIMS_RECONCILIATION_NOT_UNCERTAIN'
  | 'CLAIMS_RECONCILIATION_PREDECESSOR_MISMATCH'
  | 'CLAIMS_RECONCILIATION_TRANSITION_REFUSED'
  | 'CLAIMS_RECONCILIATION_RETRY_NOT_AUTHORIZED'
  | 'CLAIMS_RECONCILIATION_EVIDENCE_INCOMPLETE'
  | 'CLAIMS_RECONCILIATION_CONFLICT'
  | 'CLAIMS_RECONCILIATION_INTEGRITY'
  | 'CLAIMS_RECONCILIATION_UNAVAILABLE'

// `check` names the failed internal check for the acceptance suite. It is never sent to a client.
export type ReconFailure = { ok: false; code: ReconErrorCode; message: string; check: string | null }
export type ReconResult<T> = { ok: true; value: T } | ReconFailure

// Fixed messages: no database text, no identifier, no echo of the request.
export const MESSAGES: Readonly<Record<ReconErrorCode, string>> = {
  VALIDATION_ERROR: 'invalid reconciliation request',
  NOT_FOUND: 'resource not found',
  FORBIDDEN: 'permission denied',
  CLAIMS_RECONCILIATION_NOT_UNCERTAIN: 'the transport attempt is not uncertain; no case was opened',
  CLAIMS_RECONCILIATION_PREDECESSOR_MISMATCH: "the named prior event is not the case's latest event; nothing was recorded",
  CLAIMS_RECONCILIATION_TRANSITION_REFUSED: 'the event is not a legal next step for this case; nothing was recorded',
  CLAIMS_RECONCILIATION_RETRY_NOT_AUTHORIZED: 'a resend or retry is never authorized by reconciliation; nothing was recorded or sent',
  CLAIMS_RECONCILIATION_EVIDENCE_INCOMPLETE: 'the evidence of this attempt could not be read completely; nothing was recorded or derived',
  CLAIMS_RECONCILIATION_CONFLICT: 'the request could not be recorded safely; read the case before trying again',
  CLAIMS_RECONCILIATION_INTEGRITY: 'the source, scope or stored history is inconsistent; nothing was recorded or derived',
  CLAIMS_RECONCILIATION_UNAVAILABLE: 'the database is not available; no conclusion was reached',
}

export const failure = (code: ReconErrorCode, check: string | null = null): ReconFailure => ({ ok: false, code, message: MESSAGES[code], check })
