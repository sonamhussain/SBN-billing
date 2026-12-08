// A9.2 — Claims Exchange Adapter Contracts & Route Selection (contract A9-ROUTE-SELECT-1, packet v3).
//
// A9.2 answers one read-only question: for this facility, on this registered route and environment, is there one
// internally reviewed, currently usable A9.1 configuration that later modules may treat as a route CANDIDATE? The answer
// is never permission to connect or transmit: transportAuthorized is the literal false. A9.1 stays the only owner of
// configuration, history and current usability; A9.2 consumes its two transaction-aware readers in one read-only snapshot,
// checks that their facts agree (K1–K11), and maps them. It writes nothing, locks nothing and calls nothing outside.

import type { BlockingReason, Environment, RouteType } from '../claims-exchange-profile/claims-exchange-profile.types.ts'

export type { Environment, RouteType }

export const ROUTE_SELECT_CONTRACT = 'A9-ROUTE-SELECT-1' as const
export const ADAPTER_INTERFACE_CONTRACT = 'A9-ADAPTER-INTERFACE-1' as const

// §2 — exactly three candidate statuses. INTEGRITY_CONFLICT is an error response, never a status.
export const candidateStatuses = ['ROUTE_CANDIDATE', 'CONFIGURATION_ONLY', 'NOT_SELECTABLE'] as const
export type CandidateStatus = (typeof candidateStatuses)[number]

// §2 — the eight reasons, in their fixed output order (C1: ROUTE_ENVIRONMENT_MISMATCH removed).
export const reasons = [
  'PROFILE_ABSENT',
  'PROFILE_NOT_REVIEWED',
  'PROFILE_RETURNED',
  'PROFILE_SUSPENDED',
  'EVIDENCE_EXPIRED',
  'CUSTODY_NOT_ELIGIBLE',
  'REGULATORY_SCOPE_CHANGED',
  'TRANSPORT_GATE_NOT_ESTABLISHED',
] as const
export type Reason = (typeof reasons)[number]

// §3 step 5 — A9.1 blocking reason to A9.2 reason. REGULATORY_PROFILE_AMBIGUOUS has no reason: it is refused by K11.
export const REASON_OF_BLOCKING: Readonly<Record<Exclude<BlockingReason, 'REGULATORY_PROFILE_AMBIGUOUS'>, Reason>> = {
  NOT_REVIEWED: 'PROFILE_NOT_REVIEWED',
  RETURNED: 'PROFILE_RETURNED',
  SUSPENDED: 'PROFILE_SUSPENDED',
  PRODUCTION_NOT_ENABLED: 'TRANSPORT_GATE_NOT_ESTABLISHED',
  EVIDENCE_EXPIRED: 'EVIDENCE_EXPIRED',
  CUSTODY_INVALID: 'CUSTODY_NOT_ELIGIBLE',
  REGULATORY_PROFILE_NOT_CURRENT: 'REGULATORY_SCOPE_CHANGED',
}

// §2 — the A9.2-owned output. Nothing else is ever returned: no reference, no secret, no presence flag.
export type RouteCandidate = {
  contractVersion: typeof ROUTE_SELECT_CONTRACT
  organizationId: string
  facilityId: string
  routeType: RouteType
  environment: Environment
  profileVersionId: string | null
  profileFingerprintSha256: string | null
  regulatoryProfileId: string | null
  status: CandidateStatus
  reasons: readonly Reason[]
  transportAuthorized: false
  evaluatedAt: string
}

// The exact key set of RouteCandidate, in interface order (T057, supports() S1).
export const CANDIDATE_KEYS = [
  'contractVersion',
  'organizationId',
  'facilityId',
  'routeType',
  'environment',
  'profileVersionId',
  'profileFingerprintSha256',
  'regulatoryProfileId',
  'status',
  'reasons',
  'transportAuthorized',
  'evaluatedAt',
] as const satisfies readonly (keyof RouteCandidate)[]

// §2, clarification 3 — a type boundary only. A descriptor describes a route family; it has no send, fetch, serialize,
// connect or credentials member. supports() true means compatibility only, never permission to connect or transmit.
export interface ClaimsExchangeAdapterContract {
  readonly routeType: RouteType
  readonly adapterContractVersion: typeof ADAPTER_INTERFACE_CONTRACT
  supports(candidate: RouteCandidate): boolean
}

// §4 — the A2 facility identity A9.2 reads (identity and organization only).
export type RouteRequestFacility = { id: string; organizationId: string }

// §4 — the exported function's result. Every refusal uses an existing API error code.
export type RouteSelectionCode = 'VALIDATION_ERROR' | 'NOT_FOUND' | 'INTEGRITY_CONFLICT'
export type RouteSelection = { ok: true; value: RouteCandidate } | { ok: false; code: RouteSelectionCode; message: string }

// The consistency check that refused (internal only: it is never sent to a client; the acceptance suite reads it).
export const consistencyChecks = ['OWNER_REFUSAL', 'K1', 'K2', 'K3', 'K4', 'K5', 'K6', 'K7', 'K8', 'K9', 'K10', 'K11'] as const
export type ConsistencyCheck = (typeof consistencyChecks)[number]

// §5, §7 — fixed messages: no database text, no reference, no echo of the request.
export const MESSAGES: Readonly<Record<RouteSelectionCode, string>> = {
  VALIDATION_ERROR: 'unsupported route type, environment or request',
  NOT_FOUND: 'resource not found',
  INTEGRITY_CONFLICT: 'the stored configuration facts are inconsistent; no route candidate was produced',
}

// §5 — both permissions are required on the A9.2 read (correction 1). No new permission exists.
export const FACILITY_READ_PERMISSION = 'facility.read' as const
