// A9.7 — Inbound Acknowledgements, Rejections & Status Normalization (contract A9-INBOUND-EVIDENCE-1).
//
// A9.7 records one controlled synthetic inbound envelope: its exact bounded bytes and SHA-256, an exact correlation to
// one A9.6 attempt (or a quarantine with a reason), and exactly one immutable normalization. Ingestion is an internal
// function only: there is no POST, webhook, callback, polling or receiver.
//
// FENCE: transport observation ≠ inbound acknowledgement; inbound synthetic signal ≠ payer decision. Every output
// carries sourceAuthority CONTROLLED_SYNTHETIC, externalReceiptAuthority / claimAdjudication / paymentStatus
// NOT_ESTABLISHED and transportAuthorized false. A9.7 never changes an A9.6 attempt or event and never keeps a mutable
// "latest status"; several signals for one attempt stay separate records, and A9.8 decides what they imply.

import { READ_PERMISSION as TRANSPORT_READ_PERMISSION } from '../claims-exchange-transport/transport.types.ts'

export const INBOUND_CONTRACT = 'A9-INBOUND-EVIDENCE-1' as const

// Implementation choice 1 — the only database login that may insert into the two inbound tables. It is provisioned by
// the database administrator with its own credential (CLAIMS_INBOUND_DATABASE_URL); no other role is a member of it,
// so the application login can never assume it. The A9.5 and A9.6 writers are not reused.
export const INBOUND_WRITER_ROLE = 'sbn_claims_inbound_writer' as const

// §03 — the internal fixture format. NOT an eClaimLink wire contract; neither the shape nor its codes are DHA facts.
export const FIXTURE_FORMAT = 'SBN-SYN-ACK-1' as const
export const SOURCE_AUTHORITY = 'CONTROLLED_SYNTHETIC' as const
export const CONTENT_ENCODING = 'identity' as const // Q3: the only accepted ingress encoding
export const NOT_ESTABLISHED = 'NOT_ESTABLISHED' as const
export const MIN_ENVELOPE_BYTES = 1
export const MAX_ENVELOPE_BYTES = 8192

// The closed key set of an intact fixture, in this exact set (no more, no fewer).
export const fixtureKeys = ['contract', 'attemptId', 'signalCode', 'marker'] as const

// §04 / Q1 — two independent classifications plus their reasons.
export const correlations = ['BOUND', 'QUARANTINED'] as const
export type Correlation = (typeof correlations)[number]

export const inboundSignals = ['RECEIPT_OBSERVED', 'FORMAT_REJECTION_OBSERVED', 'BUSINESS_REJECTION_OBSERVED', 'PROCESSING_PENDING_OBSERVED', 'UNMAPPED_SIGNAL'] as const
export type InboundSignal = (typeof inboundSignals)[number]
export type KnownSignal = Exclude<InboundSignal, 'UNMAPPED_SIGNAL'>

// Q1 — the signal's own reason, separate from the quarantine reason. Set only on a BOUND, unmapped signal.
export const signalReasons = ['UNMAPPED_CODE'] as const
export type SignalReason = (typeof signalReasons)[number]

// Q1 + R1: UNMAPPED_CODE moved to signalReasons; CONTRADICTORY_OWNER_FACTS removed (inconsistent A9.6 history is a 409
// integrity refusal with nothing written).
export const quarantineReasons = ['MALFORMED_FIXTURE', 'ATTEMPT_NOT_FOUND', 'SCOPE_MISMATCH', 'ATTEMPT_NOT_BEGUN'] as const
export type QuarantineReason = (typeof quarantineReasons)[number]

// §04 — the local fixture manifest's codes, and nothing else. Any other code is UNMAPPED_SIGNAL.
export const SIGNAL_MAP: Readonly<Record<string, KnownSignal>> = Object.freeze({
  SYN_ACK_RECEIPT: 'RECEIPT_OBSERVED',
  SYN_REJECT_FORMAT: 'FORMAT_REJECTION_OBSERVED',
  SYN_REJECT_BUSINESS: 'BUSINESS_REJECTION_OBSERVED',
  SYN_STATUS_PENDING: 'PROCESSING_PENDING_OBSERVED',
})
export const knownSignalCodes = Object.keys(SIGNAL_MAP) as readonly string[]

export const READ_PERMISSION = 'claimsInbound.read' as const
export { TRANSPORT_READ_PERMISSION }

// Q4 — bounded deterministic pagination, ordered by (recorded_at, id).
export const PAGE_DEFAULT_LIMIT = 50
export const PAGE_MAX_LIMIT = 100

// §03 — what a trusted internal caller presents. Every field is validated; none is trusted by type.
export type FixtureIngress = {
  fixtureSourceId: unknown
  fixtureMessageId: unknown
  sourceManifestSha256: unknown
  contentEncoding: unknown
  envelopeBytes: unknown
}

// The trusted caller scope. It never comes from the envelope's JSON. The actor is the operator who stages the synthetic
// fixture (head developer decision, 18 December 2026): the journal needs a user, and there is no system identity. The
// actor's own membership of the organization is verified by the service and by the SQL guard; no write permission
// exists, because ingestion has no public entry point.
export type IngestScope = { organizationId: string; facilityId: string; actorUserId: string; actorMembershipId: string }

// An intact, parsed fixture.
export type ParsedFixture = { contract: typeof FIXTURE_FORMAT; attemptId: string; signalCode: string; marker: string }

// The admitted envelope, before any database read.
export type AdmittedEnvelope = {
  fixtureSourceId: string
  fixtureMessageId: string
  manifestSha256: string
  bytes: Uint8Array
  envelopeSha256: string
  templateId: string
  fixture: ParsedFixture | null // null = MALFORMED_FIXTURE
}

// The classification that becomes one normalization row.
export type Classification = {
  correlation: Correlation
  matchedAttemptId: string | null
  normalizedSignal: InboundSignal
  signalReason: SignalReason | null
  quarantineReason: QuarantineReason | null
  sourceSignalCode: string | null
}

// §09 + Q1 — the metadata-only answer. NEVER envelope bytes, raw response, payer text or patient fields.
export type InboundEvidenceDto = {
  contractVersion: typeof INBOUND_CONTRACT
  envelopeId: string
  attemptId: string | null
  fixtureSourceId: string
  fixtureMessageId: string
  envelopeSha256: string
  correlation: Correlation
  signal: InboundSignal
  signalReason: SignalReason | null
  quarantineReason: QuarantineReason | null
  sourceAuthority: typeof SOURCE_AUTHORITY
  externalReceiptAuthority: typeof NOT_ESTABLISHED
  claimAdjudication: typeof NOT_ESTABLISHED
  paymentStatus: typeof NOT_ESTABLISHED
  transportAuthorized: false
  recordedAt: string
}

// The exact key set of InboundEvidenceDto, in interface order (T085).
export const INBOUND_EVIDENCE_DTO_KEYS = [
  'contractVersion',
  'envelopeId',
  'attemptId',
  'fixtureSourceId',
  'fixtureMessageId',
  'envelopeSha256',
  'correlation',
  'signal',
  'signalReason',
  'quarantineReason',
  'sourceAuthority',
  'externalReceiptAuthority',
  'claimAdjudication',
  'paymentStatus',
  'transportAuthorized',
  'recordedAt',
] as const satisfies readonly (keyof InboundEvidenceDto)[]

export type IngestOutcome = { evidence: InboundEvidenceDto; replayed: boolean }

export type Page<T> = { items: T[]; nextCursor: string | null }
export type PageRequest = { after: string | null; limit: number }

export type InboundErrorCode =
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'CLAIMS_INBOUND_SOURCE_REFUSED'
  | 'CLAIMS_INBOUND_CONFLICT'
  | 'CLAIMS_INBOUND_INTEGRITY'

export type InboundResult<T> = { ok: true; value: T } | { ok: false; code: InboundErrorCode; message: string }

// Fixed messages: no database text, no identifier, no echo of untrusted bytes or values.
export const MESSAGES: Readonly<Record<InboundErrorCode, string>> = {
  VALIDATION_ERROR: 'invalid inbound evidence request',
  NOT_FOUND: 'resource not found',
  FORBIDDEN: 'permission denied',
  CLAIMS_INBOUND_SOURCE_REFUSED: 'the inbound fixture was refused before anything was recorded',
  CLAIMS_INBOUND_CONFLICT: 'the message key is already recorded with different content; nothing was recorded',
  CLAIMS_INBOUND_INTEGRITY: 'the transport attempt history is inconsistent; nothing was recorded or derived',
}
