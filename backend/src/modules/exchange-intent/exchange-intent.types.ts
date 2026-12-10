// A9.3 — Eligibility & Prior Authorization Exchange Adapter Contracts (contract A9-EXCHANGE-INTENT-1, packet v3).
//
// A9.3 answers one read-only question: for this Encounter, on this registered route and environment, could an
// eligibility or prior-authorization exchange be PREPARED from the owners' current facts, and if not, why not? The
// answer is an internal intent descriptor only. It is never a request, never an eligibility or authorization outcome and
// never permission to connect or send: externalRequestAuthorized is the literal false. A9.2 stays the only owner of
// route selection, A4 of the Encounter and its commercial coherence, A5.2 of verifications and A5.3 of authorizations;
// A9.3 reads them through their existing transaction-aware readers in one read-only snapshot and writes nothing.

import type { Environment, RouteType } from '../claims-exchange-route/route.types.ts'

export type { Environment, RouteType }

export const EXCHANGE_INTENT_CONTRACT = 'A9-EXCHANGE-INTENT-1' as const

// §2 — the two intent kinds. Anything else is a VALIDATION_ERROR (there is no "unsupported intent" outcome).
export const intentKinds = ['ELIGIBILITY_CHECK', 'PRIOR_AUTH_CHECK'] as const
export type IntentKind = (typeof intentKinds)[number]

// §2 — exactly three states. INTEGRITY_CONFLICT is an error response, never a state.
export const intentStates = ['NOT_PREPARABLE', 'PREPARED_SYNTHETIC', 'DEFERRED_EXTERNAL'] as const
export type IntentState = (typeof intentStates)[number]

// §2 — the five descriptor reasons, in their fixed output order (§5 Phase C).
export const intentReasons = [
  'ROUTE_NOT_SELECTABLE',
  'EXTERNAL_SCHEMA_UNVERIFIED',
  'RIGHTS_NOT_ESTABLISHED',
  'CONTEXT_MISMATCH',
  'MISSING_AUTHORITATIVE_BASIS',
] as const
export type IntentReason = (typeof intentReasons)[number]

// §5 Phase D — any of these makes the intent NOT_PREPARABLE.
export const BLOCKING_REASONS: readonly IntentReason[] = ['ROUTE_NOT_SELECTABLE', 'CONTEXT_MISMATCH', 'MISSING_AUTHORITATIVE_BASIS']

// §6 — the synthetic staged-response labels and their SEPARATE classification vocabulary. A classification is never a
// descriptor reason and a descriptor reason is never a classification (T080).
export const stagedLabels = ['TEST_RESPONSE_WITH_EVIDENCE', 'TEST_TIMEOUT', 'TEST_EMPTY', 'TEST_MALFORMED', 'TEST_UNKNOWN_CODE', 'TEST_DUPLICATE'] as const
export type StagedLabel = (typeof stagedLabels)[number]
export const stagedClassifications = ['SOURCE_NOT_NORMALIZED', 'EVIDENCE_NOT_ESTABLISHED'] as const
export type StagedClassificationCode = (typeof stagedClassifications)[number]

export const CLASSIFICATION_OF_LABEL: Readonly<Record<StagedLabel, StagedClassificationCode>> = {
  TEST_RESPONSE_WITH_EVIDENCE: 'SOURCE_NOT_NORMALIZED',
  TEST_TIMEOUT: 'EVIDENCE_NOT_ESTABLISHED',
  TEST_EMPTY: 'EVIDENCE_NOT_ESTABLISHED',
  TEST_MALFORMED: 'SOURCE_NOT_NORMALIZED',
  TEST_UNKNOWN_CODE: 'SOURCE_NOT_NORMALIZED',
  TEST_DUPLICATE: 'SOURCE_NOT_NORMALIZED',
}

export type StagedClassification = {
  contractVersion: typeof EXCHANGE_INTENT_CONTRACT
  label: StagedLabel
  classification: StagedClassificationCode
  recordable: false
}

// §2, §3 — the source the intent is planned on. The A5.3 fields are approved historical facts only: they never imply
// applicability, approval, supersession or eligibility for submission, and they never change the state or reasons.
export type SourceRef =
  | { owner: 'A4.9'; id: string }
  | { owner: 'A5.2'; id: string }
  | { owner: 'A5.3'; id: string; priorAuthorizationId: string; version: number; laterVersionRecorded: boolean }

// §2 — the A9.3-owned output. Nothing else is ever returned: no status, freshness, validity, reference or identifier.
export type ExchangeIntentDescriptor = {
  contractVersion: typeof EXCHANGE_INTENT_CONTRACT
  kind: IntentKind
  state: IntentState
  reasons: readonly IntentReason[]
  organizationId: string
  facilityId: string
  encounterId: string
  routeCandidateContract: 'A9-ROUTE-SELECT-1'
  routeProfileVersionId: string | null
  routeFingerprintSha256: string | null
  routeType: RouteType
  environment: Environment
  sourceRef: SourceRef
  externalRequestAuthorized: false
  evaluatedAt: string
}

// The exact key set of ExchangeIntentDescriptor, in interface order (T086).
export const DESCRIPTOR_KEYS = [
  'contractVersion',
  'kind',
  'state',
  'reasons',
  'organizationId',
  'facilityId',
  'encounterId',
  'routeCandidateContract',
  'routeProfileVersionId',
  'routeFingerprintSha256',
  'routeType',
  'environment',
  'sourceRef',
  'externalRequestAuthorized',
  'evaluatedAt',
] as const satisfies readonly (keyof ExchangeIntentDescriptor)[]

// §5 — every refusal uses an existing API error code.
export type IntentCode = 'VALIDATION_ERROR' | 'NOT_FOUND' | 'INTEGRITY_CONFLICT'
export type IntentPlan = { ok: true; value: ExchangeIntentDescriptor } | { ok: false; code: IntentCode; message: string }

// The Phase A step that refused (internal only: it never reaches a client; the acceptance suite reads it).
export const refusalSteps = [
  'A1_REQUEST',
  'A2_ENCOUNTER',
  'A3_SOURCE_MISSING',
  'A4_SOURCE_FOREIGN',
  'A5_ROUTE_OWNER',
  'A5_ROUTE_CONTRACT',
  'A6A_PARENT_VERSION',
  'A6B_MEMBERSHIP',
  'A6C_COMMERCIAL_COHERENCE',
] as const
export type RefusalStep = (typeof refusalSteps)[number]

// §5, §8 — fixed messages: no database text, no owner message, no identifier, no echo of the request.
export const MESSAGES: Readonly<Record<IntentCode, string>> = {
  VALIDATION_ERROR: 'unsupported intent kind, route type, environment or request',
  NOT_FOUND: 'resource not found',
  INTEGRITY_CONFLICT: 'the stored owner facts are inconsistent; no exchange intent was produced',
}
export const COMMERCIAL_INCOHERENCE_MESSAGE = 'the stored commercial context is inconsistent; no exchange intent was produced'

// §5 — the read permissions. The three common ones plus one per kind; no new permission exists.
export const COMMON_PERMISSIONS = ['encounter.read', 'facility.read', 'integrationProfile.read'] as const
export const READ_PERMISSION_OF_KIND: Readonly<Record<IntentKind, 'eligibilityVerification.read' | 'priorAuthorization.read'>> = {
  ELIGIBILITY_CHECK: 'eligibilityVerification.read',
  PRIOR_AUTH_CHECK: 'priorAuthorization.read',
}
