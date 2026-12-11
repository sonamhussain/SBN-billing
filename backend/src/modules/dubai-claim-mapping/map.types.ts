// A9.4 — Dubai Claim Mapping & Schema Conformance (contract A9-DUBAI-MAP-1, packet v3).
//
// A9.4 answers one read-only question: for ONE exact A6.7 frozen submission, on one registered route and environment,
// can the frozen facts be mapped deterministically onto the pinned SBN synthetic fixture package, and does the mapped
// result pass that package's structural check? The answer is never DHA conformance, an eClaimLink registration, a code
// licence, payer receipt or permission to send: externalReady and transportAuthorized are the literal false. A9.4 reads
// the owners on one READ ONLY snapshot, writes nothing, locks nothing and calls nothing outside.

import type { Environment, RouteType } from '../claims-exchange-route/route.types.ts'

export type { Environment, RouteType }

export const DUBAI_MAP_CONTRACT = 'A9-DUBAI-MAP-1' as const
export const MAPPING_TABLE_VERSION = 'MAP-TABLE-1' as const
export const ROUTE_CANDIDATE_CONTRACT = 'A9-ROUTE-SELECT-1' as const
export const DUBAI_ROUTE_TYPE = 'DUBAI_DHPO_ECLAIMLINK' as const

// The only route type that maps, and the jurisdiction and authority its frozen claim must carry (D2, D5).
export const DUBAI_JURISDICTION = 'AE-DU' as const
export const DUBAI_AUTHORITY = 'DHA' as const

// D9 — the pinned synthetic source system of the A2.9 bindings this module may read.
export const SYNTHETIC_BINDING_SOURCE = 'SBN-SYNTHETIC-A94-MAP' as const

export const messageFamilies = ['CLAIM_SUBMISSION'] as const
export type MessageFamily = (typeof messageFamilies)[number]

export const mappingModes = ['SYNTHETIC_FIXTURE', 'EXTERNAL_SCHEMA'] as const
export type MappingMode = (typeof mappingModes)[number]

export const verdicts = ['SYNTHETIC_CONFORMANT', 'SOURCE_CONFORMANT', 'BLOCKED', 'SOURCE_NOT_ESTABLISHED', 'INTEGRITY_CONFLICT'] as const
export type Verdict = (typeof verdicts)[number]

// §4 — the fixed output order of failures (the document's order).
export const failureCodes = [
  'UNSUPPORTED_PAYLOAD',
  'ROUTE_MISMATCH',
  'PROFILE_UNUSABLE',
  'PAYLOAD_DIGEST_MISMATCH',
  'MISSING_FIELD',
  'AMBIGUOUS_MAPPING',
  'CODE_RIGHTS_BLOCKED',
  'SCHEMA_MISSING',
  'SCHEMA_INVALID',
  'SCOPE_MISMATCH',
] as const
export type FailureCode = (typeof failureCodes)[number]

// A failure names a safe path, never a value.
export type Failure = { code: FailureCode; path: string | null }

export const payloadSchemaVersions = ['A6-PAYLOAD-1', 'A6-PAYLOAD-2'] as const
export type PayloadSchemaVersion = (typeof payloadSchemaVersions)[number]
export const submissionContractVersions = ['A6-SUBMISSION-1', 'A6-SUBMISSION-2'] as const
export type SubmissionContractVersion = (typeof submissionContractVersions)[number]

// D3 — the only exact contract pairs.
export const CONTRACT_PAIR: Readonly<Record<SubmissionContractVersion, PayloadSchemaVersion>> = {
  'A6-SUBMISSION-1': 'A6-PAYLOAD-1',
  'A6-SUBMISSION-2': 'A6-PAYLOAD-2',
}

export type SchemaPackageIdentity = { packageId: string; version: string; source: string; sha256: string; approvalStatus: string }

// R2 / D15 — the internal A9.5 handoff. It exists only for a SYNTHETIC_CONFORMANT result and is never transmission
// authorization. It carries no bytes.
export type DubaiMappingIdentity = {
  contractVersion: typeof DUBAI_MAP_CONTRACT
  mappingTableVersion: typeof MAPPING_TABLE_VERSION
  submissionId: string
  payloadSchemaVersion: PayloadSchemaVersion
  payloadSha256: string
  facilityId: string
  messageFamily: MessageFamily
  mode: 'SYNTHETIC_FIXTURE'
  routeType: typeof DUBAI_ROUTE_TYPE
  environment: Environment
  routeCandidateContract: typeof ROUTE_CANDIDATE_CONTRACT
  routeProfileVersionId: string
  routeFingerprintSha256: string
  schemaPackageId: string
  schemaPackageSha256: string
  sourceBindingSha256: string
  verdict: 'SYNTHETIC_CONFORMANT'
  outputSha256: string
  outputByteLength: number
  mappingIdentitySha256: string
}

// The exact key order of DubaiMappingIdentity (T101, T128). mappingIdentitySha256 is the SHA-256 of
// JSON.stringify of every other value, as an array in this order.
export const DUBAI_MAPPING_IDENTITY_KEYS = [
  'contractVersion',
  'mappingTableVersion',
  'submissionId',
  'payloadSchemaVersion',
  'payloadSha256',
  'facilityId',
  'messageFamily',
  'mode',
  'routeType',
  'environment',
  'routeCandidateContract',
  'routeProfileVersionId',
  'routeFingerprintSha256',
  'schemaPackageId',
  'schemaPackageSha256',
  'sourceBindingSha256',
  'verdict',
  'outputSha256',
  'outputByteLength',
  'mappingIdentitySha256',
] as const satisfies readonly (keyof DubaiMappingIdentity)[]

// §4 — the bounded result. Ids, typed codes, digests, a byte length and safe paths only: never bytes, XML, a patient,
// member or policy value, an external identifier value, a diagnosis or a code text.
export type DubaiMappingResult = {
  contractVersion: typeof DUBAI_MAP_CONTRACT
  submissionId: string
  claimId: string
  organizationId: string
  // The frozen header facility; null only when the frozen bytes do not decode (§5 step 4).
  facilityId: string | null
  submissionContractVersion: SubmissionContractVersion
  payloadSchemaVersion: PayloadSchemaVersion
  payloadSha256: string
  messageFamily: MessageFamily
  mode: MappingMode
  routeType: RouteType
  environment: Environment
  routeCandidateContract: typeof ROUTE_CANDIDATE_CONTRACT
  routeProfileVersionId: string | null
  routeFingerprintSha256: string | null
  schemaPackage: SchemaPackageIdentity | null
  codingVerificationStatus: string
  lifecycleState: string
  verdict: Verdict
  failures: readonly Failure[]
  sourceBindingSha256: string | null
  outputByteLength: number | null
  outputSha256: string | null
  identity: DubaiMappingIdentity | null
  externalReady: false
  transportAuthorized: false
  evaluatedAt: string
}

// The exact key set of DubaiMappingResult, in interface order.
export const RESULT_KEYS = [
  'contractVersion',
  'submissionId',
  'claimId',
  'organizationId',
  'facilityId',
  'submissionContractVersion',
  'payloadSchemaVersion',
  'payloadSha256',
  'messageFamily',
  'mode',
  'routeType',
  'environment',
  'routeCandidateContract',
  'routeProfileVersionId',
  'routeFingerprintSha256',
  'schemaPackage',
  'codingVerificationStatus',
  'lifecycleState',
  'verdict',
  'failures',
  'sourceBindingSha256',
  'outputByteLength',
  'outputSha256',
  'identity',
  'externalReady',
  'transportAuthorized',
  'evaluatedAt',
] as const satisfies readonly (keyof DubaiMappingResult)[]

export type DubaiMappingRequest = {
  submissionId: unknown
  messageFamily: unknown
  mode: unknown
  routeType: unknown
  environment: unknown
}

export type MappingErrorCode = 'VALIDATION_ERROR' | 'NOT_FOUND' | 'INTEGRITY_CONFLICT'

// The refused step, kept for the acceptance suite; it never reaches a client.
export const refusalSteps = [
  'S1_REQUEST',
  'S2_SUBMISSION',
  'S3_PAYLOAD_DIGEST',
  'S3_EVIDENCE_PACKAGE',
  'S3_SEAL',
  'S3_CONTRACT_PAIR',
  'S3_DECODED_VERSION',
  'S3_CODING_OWNER',
  'S3_LIFECYCLE_OWNER',
  'S5_ROUTE_OWNER',
] as const
export type RefusalStep = (typeof refusalSteps)[number]

// outputBytes stays in process: it is returned only to in-process callers (the acceptance suite and a future approved
// A9.5 recompute) and is never serialized by the route (T081).
export type PreparedMapping = { result: DubaiMappingResult; outputBytes: Buffer | null }
export type MappingOutcome = { ok: true; value: PreparedMapping } | { ok: false; code: MappingErrorCode; message: string }
export type MappingOutcomeDetail = MappingOutcome | { ok: false; code: MappingErrorCode; message: string; step: RefusalStep }

// Fixed messages: no database text, no value, no echo of the request (T081–T084).
export const MESSAGES: Readonly<Record<MappingErrorCode, string>> = {
  VALIDATION_ERROR: 'unsupported message family, mapping mode, route type, environment or request',
  NOT_FOUND: 'resource not found',
  INTEGRITY_CONFLICT: 'the frozen submission or its owner facts are inconsistent; no mapping was produced',
}

// D14 — the five existing permissions the route requires. No new permission exists.
export const REQUIRED_PERMISSIONS = ['claimFreeze.read', 'codingRelease.read', 'facility.read', 'integrationProfile.read', 'external_identifier.read'] as const
