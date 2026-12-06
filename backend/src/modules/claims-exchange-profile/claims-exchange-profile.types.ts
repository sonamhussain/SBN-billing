// A9.1 — Integration Profile, Onboarding & Credential Governance (contract A9-PROFILE-1).
//
// A claims-exchange profile is the internally reviewed configuration of one facility for one claims-exchange route in
// one environment: which endpoint profile, which credential custodian, which onboarding evidence and which regulatory
// profile it is bound to. It is configuration governance only. A9.1 has no vault access, no connectivity, no payer
// communication, no transmission and no regulatory activation. Versions and events are append-only; every state,
// scope state and usability is derived on read from the exact event sequence and is never stored.

export const PROFILE_CONTRACT_VERSION = 'A9-PROFILE-1'

// §3.1 — the route registry. No other route exists; Abu Dhabi and the Northern Emirates need their own approval and
// inherit nothing from Dubai.
export const routeTypes = ['DUBAI_DHPO_ECLAIMLINK', 'CONTROLLED_SYNTHETIC'] as const
export type RouteType = (typeof routeTypes)[number]

export const environments = ['SYNTHETIC', 'SANDBOX', 'PRODUCTION'] as const
export type Environment = (typeof environments)[number]

export type RouteRule = {
  environments: readonly Environment[]
  // The regulatory profile the route requires, or null when any jurisdiction and authority is accepted.
  regulatory: { jurisdictionCode: string; regulatoryAuthorityCode: string } | null
  // A Dubai route can never be approved without a credential reference (§5.3).
  credentialReferenceRequiredForApproval: boolean
}

export const ROUTE_REGISTRY: Record<RouteType, RouteRule> = {
  DUBAI_DHPO_ECLAIMLINK: {
    environments: ['SANDBOX', 'PRODUCTION'],
    regulatory: { jurisdictionCode: 'AE-DU', regulatoryAuthorityCode: 'DHA' },
    credentialReferenceRequiredForApproval: true,
  },
  CONTROLLED_SYNTHETIC: {
    environments: ['SYNTHETIC'],
    regulatory: null,
    credentialReferenceRequiredForApproval: false,
  },
}

// §2 — the controlled vocabulary. There is no free text and no LIVE or regulator-approval value.
export const eventCodes = ['REGISTER_PROFILE', 'REVIEW_CONFIGURATION', 'SUSPEND_CONFIGURATION'] as const
export type EventCode = (typeof eventCodes)[number]

export const decisionCodes = ['APPROVE_INTERNAL_CONFIGURATION', 'RETURN_CONFIGURATION'] as const
export type DecisionCode = (typeof decisionCodes)[number]

export const returnReasonCodes = [
  'EVIDENCE_INCOMPLETE',
  'EVIDENCE_UNVERIFIED',
  'EVIDENCE_EXPIRED',
  'EVIDENCE_REVOKED',
  'CREDENTIAL_OWNER_INVALID',
  'ROUTE_SCOPE_MISMATCH',
  'REFERENCE_FORMAT_UNSAFE',
] as const
export type ReturnReasonCode = (typeof returnReasonCodes)[number]

export const suspensionReasonCodes = [
  'EVIDENCE_EXPIRED',
  'EVIDENCE_REVOKED',
  'CREDENTIAL_CUSTODY_CHANGED',
  'SECURITY_CONCERN',
  'ROUTE_RETIRED',
  'FACILITY_SCOPE_CHANGED',
] as const
export type SuspensionReasonCode = (typeof suspensionReasonCodes)[number]

// Derived, never stored.
export const versionStates = ['CONFIGURATION_PENDING', 'CONFIGURATION_REVIEWED', 'CONFIGURATION_RETURNED', 'CONFIGURATION_SUSPENDED'] as const
export type VersionState = (typeof versionStates)[number]
export const TERMINAL_STATES: readonly VersionState[] = ['CONFIGURATION_RETURNED', 'CONFIGURATION_SUSPENDED']

export type ScopeState = 'NO_CONFIGURATION' | VersionState

export const usabilityValues = ['USABLE_FOR_LATER_CONFORMANCE', 'NOT_USABLE'] as const
export type CurrentUsability = (typeof usabilityValues)[number]

// §8 — the fixed order of blocking reasons.
export const blockingReasons = [
  'NOT_REVIEWED',
  'RETURNED',
  'SUSPENDED',
  'PRODUCTION_NOT_ENABLED',
  'EVIDENCE_EXPIRED',
  'CUSTODY_INVALID',
  'REGULATORY_PROFILE_NOT_CURRENT',
  'REGULATORY_PROFILE_AMBIGUOUS',
] as const
export type BlockingReason = (typeof blockingReasons)[number]

// §9.1 — the four permissions. integrationProfile.register also defines who may be a credential custodian (§5.1).
export const REGISTER_PERMISSION = 'integrationProfile.register'
export const REVIEW_PERMISSION = 'integrationProfile.review'
export const SUSPEND_PERMISSION = 'integrationProfile.suspend'
export const READ_PERMISSION = 'integrationProfile.read'

// §4 — the exact namespace of each reference field.
export const NAMESPACES = {
  endpointProfileReference: 'ENDPOINT:',
  onboardingEvidenceReference: 'EVIDENCE:',
  credentialSecretReference: 'VAULT_CREDENTIAL:',
  certificateSecretReference: 'VAULT_CERTIFICATE:',
} as const
export type ReferenceField = keyof typeof NAMESPACES

// §9.2 — the accepted requests (strict keys; the organization, actor, time, sequence, fingerprint and regulatory
// profile are the server's).
export type RegistrationRequest = {
  routeType: RouteType
  environment: Environment
  endpointProfileReference: string
  credentialOwnerMembershipId: string
  credentialSecretReference: string | null
  certificateSecretReference: string | null
  onboardingEvidence: {
    reference: string
    issuer: string
    retrievedOn: string
    checksumSha256: string | null
    validUntil: string | null
  }
  supersedesVersionId: string | null
}

export type ReviewRequest = {
  priorEventId: string
  decisionCode: DecisionCode
  reasonCode: ReturnReasonCode | null
}

export type SuspensionRequest = {
  priorEventId: string
  reasonCode: SuspensionReasonCode
}

// One stored version as the reducer sees it (strings: an unexpected stored value must reach the reducer and be refused
// there, not be hidden by a type).
export type VersionFacts = {
  id: string
  organizationId: string
  facilityId: string
  routeType: string
  environment: string
  supersedesVersionId: string | null
  recordedByUserId: string
  recordedByMembershipId: string
  contractVersion: string
}

export type EventFacts = {
  id: string
  profileVersionId: string
  organizationId: string
  facilityId: string
  routeType: string
  environment: string
  sequence: number
  eventCode: string
  priorEventId: string | null
  decisionCode: string | null
  reasonCode: string | null
  actorUserId: string
  actorMembershipId: string
  contractVersion: string
}

export type ScopeKey = { organizationId: string; facilityId: string; routeType: string; environment: string }

export type DerivedVersion = {
  versionId: string
  state: VersionState
  // The sequence of the version's REGISTER_PROFILE event.
  sequenceOfRegister: number
  latestEventId: string
  registeredByUserId: string
  registeredByMembershipId: string
  eventIds: string[]
}

export type DerivedScope = {
  scopeState: ScopeState
  // The versions in chain order (each later version supersedes the one before it).
  chain: DerivedVersion[]
  latest: DerivedVersion | null
  lastSequence: number
}

// §8 — the facts the usability evaluator judges, read in one snapshot at one evaluation date.
export type BoundProfileFacts = {
  id: string
  status: string
  effectiveFrom: string
  effectiveTo: string | null
  jurisdictionCode: string
  regulatoryAuthorityCode: string
}

export type UsabilityFacts = {
  state: VersionState
  routeType: string
  environment: string
  evaluatedOn: string
  evidenceValidUntil: string | null
  custodyValid: boolean
  boundProfile: BoundProfileFacts | null
  // Today's §3.2 selection for the route: the ids of every route-filtered candidate.
  selectedProfileIds: string[]
}

// §9.3 — the three constants are literal types: no code path, input or stored value can change them.
export type CredentialValidity = 'NOT_ESTABLISHED'
export type ExternalOnboarding = 'NOT_ESTABLISHED'
export type TransmissionAuthority = 'NOT_GRANTED'
export const CREDENTIAL_VALIDITY: CredentialValidity = 'NOT_ESTABLISHED'
export const EXTERNAL_ONBOARDING: ExternalOnboarding = 'NOT_ESTABLISHED'
export const TRANSMISSION_AUTHORITY: TransmissionAuthority = 'NOT_GRANTED'

export type ProfileEventView = {
  eventId: string
  sequence: number
  eventCode: EventCode
  decisionCode: DecisionCode | null
  reasonCode: string | null
  actorMembershipId: string
  recordedAt: string
}

// R4 — ClaimsExchangeProfileVersionView. The credential and certificate references are write-only: no value, no hash,
// no prefix and no length ever leaves the database through any route.
export type ClaimsExchangeProfileVersionView = {
  contractVersion: typeof PROFILE_CONTRACT_VERSION
  versionId: string
  facilityId: string
  routeType: RouteType
  environment: Environment
  facilityRegulatoryProfile: { id: string; jurisdictionCode: string; regulatoryAuthorityCode: string }
  endpointProfileReference: string
  credentialSecretReference: { present: boolean }
  certificateSecretReference: { present: boolean }
  credentialOwnerMembershipId: string
  onboardingEvidence: { reference: string; issuer: string; retrievedOn: string; checksumSha256: string | null; validUntil: string | null }
  supersedesVersionId: string | null
  recordedAt: string
  recordedByMembershipId: string
  configurationFingerprintSha256: string
  state: VersionState
  events: ProfileEventView[]
  currentUsability: CurrentUsability
  blockingReasons: BlockingReason[]
  evaluatedOn: string
  credentialValidity: CredentialValidity
  externalOnboarding: ExternalOnboarding
  transmissionAuthority: TransmissionAuthority
}

// R5 — ClaimsExchangeScopeView, the read-only A9.2 handoff. It carries no reference value at all.
export type ClaimsExchangeScopeView = {
  contractVersion: typeof PROFILE_CONTRACT_VERSION
  facilityId: string
  routeType: RouteType
  environment: Environment
  scopeState: ScopeState
  latestVersion: { versionId: string; configurationFingerprintSha256: string; state: VersionState; currentUsability: CurrentUsability; blockingReasons: BlockingReason[] } | null
  chain: { versionId: string; sequenceOfRegister: number; state: VersionState }[]
  evaluatedOn: string
  credentialValidity: CredentialValidity
  externalOnboarding: ExternalOnboarding
  transmissionAuthority: TransmissionAuthority
}

export type ProfileErrorCode =
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'CLAIMS_EXCHANGE_PROFILE_INVALID'
  | 'CLAIMS_EXCHANGE_PROFILE_REFERENCE_UNSAFE'
  | 'CLAIMS_EXCHANGE_PROFILE_ROUTE_NOT_REGISTERED'
  | 'CLAIMS_EXCHANGE_PROFILE_REGULATORY_PROFILE_MISSING'
  | 'CLAIMS_EXCHANGE_PROFILE_REGULATORY_PROFILE_AMBIGUOUS'
  | 'CLAIMS_EXCHANGE_PROFILE_SCOPE_INCOMPATIBLE'
  | 'CLAIMS_EXCHANGE_PROFILE_CUSTODY_INVALID'
  | 'CLAIMS_EXCHANGE_PROFILE_EVIDENCE_EXPIRED'
  | 'CLAIMS_EXCHANGE_PROFILE_EVIDENCE_UNVERIFIED'
  | 'CLAIMS_EXCHANGE_PROFILE_CREDENTIAL_REFERENCE_MISSING'
  | 'CLAIMS_EXCHANGE_PROFILE_LIVE_VERSION_EXISTS'
  | 'CLAIMS_EXCHANGE_PROFILE_PREDECESSOR_MISMATCH'
  | 'CLAIMS_EXCHANGE_PROFILE_STALE'
  | 'CLAIMS_EXCHANGE_PROFILE_NOT_INDEPENDENT'
  | 'CLAIMS_EXCHANGE_PROFILE_TRANSITION_REFUSED'
  | 'CLAIMS_EXCHANGE_PROFILE_CONFLICT'
  | 'CLAIMS_EXCHANGE_PROFILE_INTEGRITY'

export type ProfileResult<T> = { ok: true; value: T } | { ok: false; code: ProfileErrorCode; message: string }
