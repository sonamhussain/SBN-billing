// A9.9 — Remittance Evidence Intake & A7 Handoff (contracts A9-REMIT-EVIDENCE-1 and A9-REMIT-HANDOFF-1).
//
// A9.9 records remittance-shaped evidence that SBN itself generated: one immutable envelope for one exact source message,
// one immutable interpretation of it, and a reference a later, separately authorized A7 owner workflow may use.
//
// FENCE: a synthetic amount is a test value, never a payment, allowance, adjustment, denial, receivable or settlement.
// Amounts exist only as exact strings inside the parser; none is stored, returned, journaled or logged. A link means only
// that an exact frozen submission and attempt identity matched.
//
// externalAuthority, payerAdjudication and paymentStatus are the literal NOT_ESTABLISHED, and paymentPostingAuthorized the
// literal false, on every output.

import type { Environment, RouteType } from '../claims-exchange-profile/claims-exchange-profile.types.ts'

export const REMIT_CONTRACT = 'A9-REMIT-EVIDENCE-1' as const
export const HANDOFF_CONTRACT = 'A9-REMIT-HANDOFF-1' as const
export const FIXTURE_CONTRACT = 'SBN-SYN-REMIT-1' as const
export const FIXTURE_SOURCE_ID = 'SBN-SYN-REMIT-01' as const
export const SOURCE_KIND = 'INTERNAL_SYNTHETIC' as const
export const CHECKPOINT_DOMAIN = 'A9-REMIT-CHECKPOINT-1' as const
// C2 — the only database login that may insert into the two remittance tables. It is provisioned by the database
// administrator with its own credential, which only the A9.9 write path holds. The A9.5–A9.8 writers are not reused.
export const REMITTANCE_WRITER_ROLE = 'sbn_claims_remittance_writer' as const

export const SYNTHETIC_ROUTE_TYPE = 'CONTROLLED_SYNTHETIC' as const satisfies RouteType
export const SYNTHETIC_ENVIRONMENT = 'SYNTHETIC' as const satisfies Environment
export const NOT_ESTABLISHED = 'NOT_ESTABLISHED' as const

export const MAX_BYTES = 8192
export const MAX_ITEMS = 25
export const LIST_DEFAULT_LIMIT = 50
export const LIST_MAX_LIMIT = 100

export const STAGE_PERMISSION = 'remittanceEvidence.stage' as const
export const READ_PERMISSION = 'remittanceEvidence.read' as const

// §03 — the fixture as the parser yields it. syntheticAmount stays the exact source string; it never leaves the module.
export const fixtureCurrencies = ['AED', 'USD'] as const
export type FixtureCurrency = (typeof fixtureCurrencies)[number]
export type FixtureLine = { lineRef: string; syntheticAmount: string }
export type Fixture = {
  fixtureVersion: typeof FIXTURE_CONTRACT
  messageId: string
  submissionId: string
  attemptId: string
  currency: FixtureCurrency
  lines: readonly FixtureLine[]
}

// C3 — the closed result matrix. Reasons are controlled source limitations, never payer vocabulary.
export const bindingStatuses = ['SYNTHETIC_LINKED_ONLY', 'QUARANTINED', 'UNSUPPORTED_FORMAT'] as const
export type BindingStatus = (typeof bindingStatuses)[number]
export const quarantineReasons = ['ATTEMPT_NOT_FOUND', 'SUBMISSION_MISMATCH', 'ATTEMPT_NOT_BEGUN', 'AMBIGUOUS_REFERENCE'] as const
export type QuarantineReason = (typeof quarantineReasons)[number]
export const LINE_REFERENCE_GAP = 'LINE_REFERENCE_GAP' as const
export const UNKNOWN_FIXTURE_VERSION = 'UNKNOWN_FIXTURE_VERSION' as const
export type ReasonCode = QuarantineReason | typeof LINE_REFERENCE_GAP | typeof UNKNOWN_FIXTURE_VERSION

export type Interpretation =
  | { bindingStatus: 'SYNTHETIC_LINKED_ONLY'; reasonCode: typeof LINE_REFERENCE_GAP | null }
  | { bindingStatus: 'QUARANTINED'; reasonCode: QuarantineReason }
  | { bindingStatus: 'UNSUPPORTED_FORMAT'; reasonCode: typeof UNKNOWN_FIXTURE_VERSION }

// C1 — the immutable identity of one exact A6.7 freeze, read before the write and compared again inside it.
export type FrozenIdentity = {
  submissionId: string
  claimId: string
  organizationId: string
  facilityId: string // the FROZEN header facility
  payloadSha256: string
  manifestSha256: string
  packageSealSha256: string
  submissionContractVersion: string
  payloadSchemaVersion: string
  lineSequences: readonly number[]
}

export type OwnerHead = { id: string; lastEventId: string; lastSequence: number }

// §08 — the request, exactly three identifiers. The submission comes from the path; the actor, the organization, the
// bytes, the amounts and every owner fact come from the server.
export type StageRequest = { fixtureId: string; messageId: string; attemptId: string }

export type HandoffReference = {
  contractVersion: typeof HANDOFF_CONTRACT
  claimSubmissionId: string
  sourceKind: typeof SOURCE_KIND
  sourceReference: string
  status: 'REFERENCE_ONLY'
  recordableByA99: false
  externalVerified: false
}

export type RemittanceView = {
  contractVersion: typeof REMIT_CONTRACT
  envelopeId: string
  submissionId: string
  attemptId: string | null
  messageId: string
  sourceSha256: string
  bindingStatus: BindingStatus
  reasonCode: ReasonCode | null
  externalAuthority: typeof NOT_ESTABLISHED
  payerAdjudication: typeof NOT_ESTABLISHED
  paymentStatus: typeof NOT_ESTABLISHED
  paymentPostingAuthorized: false
  handoff: HandoffReference | null
  recordedAt: string
}

// The exact key sets, in interface order (T087).
export const REMITTANCE_VIEW_KEYS = [
  'contractVersion',
  'envelopeId',
  'submissionId',
  'attemptId',
  'messageId',
  'sourceSha256',
  'bindingStatus',
  'reasonCode',
  'externalAuthority',
  'payerAdjudication',
  'paymentStatus',
  'paymentPostingAuthorized',
  'handoff',
  'recordedAt',
] as const satisfies readonly (keyof RemittanceView)[]
export const HANDOFF_KEYS = ['contractVersion', 'claimSubmissionId', 'sourceKind', 'sourceReference', 'status', 'recordableByA99', 'externalVerified'] as const satisfies readonly (keyof HandoffReference)[]

export type StageAnswer = { replayed: boolean; evidence: RemittanceView } // 201 a new record, 200 an exact replay
export type HandoffAnswer = { handoff: HandoffReference | null }
export type InventoryPage = { after: { recordedAt: string; id: string } | null; limit: number }
export type InventoryView = { submissionId: string; items: RemittanceView[]; nextCursor: string | null }

export type RemitErrorCode =
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'CLAIMS_REMITTANCE_CONFLICT'
  | 'CLAIMS_REMITTANCE_INTEGRITY'
  | 'CLAIMS_REMITTANCE_UNAVAILABLE'

// `check` names the failed internal check for the acceptance suite. It is never sent to a client.
export type RemitFailure = { ok: false; code: RemitErrorCode; message: string; check: string | null }
export type RemitResult<T> = { ok: true; value: T } | RemitFailure

// Fixed messages: no database text, no identifier, no echo of the request.
export const MESSAGES: Readonly<Record<RemitErrorCode, string>> = {
  VALIDATION_ERROR: 'invalid remittance evidence request',
  NOT_FOUND: 'resource not found',
  FORBIDDEN: 'permission denied',
  CLAIMS_REMITTANCE_CONFLICT: 'the message could not be recorded safely; read the evidence of this submission before trying again',
  CLAIMS_REMITTANCE_INTEGRITY: 'the source, scope or stored history is inconsistent; nothing was recorded or derived',
  CLAIMS_REMITTANCE_UNAVAILABLE: 'the database is not available; no conclusion was reached',
}

export const failure = (code: RemitErrorCode, check: string | null = null): RemitFailure => ({ ok: false, code, message: MESSAGES[code], check })
