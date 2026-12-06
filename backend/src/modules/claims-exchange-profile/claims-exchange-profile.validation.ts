import {
  type DecisionCode,
  type Environment,
  NAMESPACES,
  ROUTE_REGISTRY,
  type ReferenceField,
  type RegistrationRequest,
  type ReturnReasonCode,
  type ReviewRequest,
  type RouteType,
  type SuspensionReasonCode,
  type SuspensionRequest,
  decisionCodes,
  environments,
  returnReasonCodes,
  routeTypes,
  suspensionReasonCodes,
} from './claims-exchange-profile.types.ts'

// A9.1 §4 and §9.2 — the strict request shapes. Every key is named; any other key (an organization, authority,
// status, timestamp, actor, fingerprint, sequence, regulatory profile id, contract version or provider) is refused,
// never ignored. Whether the custodian, the regulatory profile, the scope history and the dates allow the request is
// decided later, in the service and again in the database. A refusal never echoes a submitted reference value.

export type ValidationCode = 'CLAIMS_EXCHANGE_PROFILE_INVALID' | 'CLAIMS_EXCHANGE_PROFILE_REFERENCE_UNSAFE' | 'CLAIMS_EXCHANGE_PROFILE_ROUTE_NOT_REGISTERED'
export type Validated<T> = { ok: true; value: T } | { ok: false; code: ValidationCode; message: string }

const invalid = (message: string): Validated<never> => ({ ok: false, code: 'CLAIMS_EXCHANGE_PROFILE_INVALID', message })
const unsafe = (field: string): Validated<never> => ({ ok: false, code: 'CLAIMS_EXCHANGE_PROFILE_REFERENCE_UNSAFE', message: `${field} is not a safe reference; nothing was written` })

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const isProfileUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value)

export const isPlainObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

const oneOf = <T extends string>(values: readonly T[], value: unknown): value is T => typeof value === 'string' && (values as readonly string[]).includes(value)

// §4 — refused in every reference field, before the namespace is judged.
const UNSAFE_FRAGMENTS = ['://', '@', '=', '?', '~']
const UNSAFE_WORDS = /bearer|-----begin|password|secret|token|apikey/i
const WHITESPACE_OR_CONTROL = /[\s\u0000-\u001f\u007f-\u009f]/
const BASE64_RUN = /[A-Za-z0-9+/]{40,}/

export function isUnsafeReference(value: string): boolean {
  return UNSAFE_FRAGMENTS.some((fragment) => value.includes(fragment)) || UNSAFE_WORDS.test(value) || WHITESPACE_OR_CONTROL.test(value) || BASE64_RUN.test(value)
}

// §4 — the common key pattern after the exact namespace.
const KEY = /^[A-Za-z0-9._-]{1,128}$/

// The reference of one field: unsafe content first (400 REFERENCE_UNSAFE), then the exact namespace and key pattern
// (400 INVALID). A namespace of another field is refused like any other wrong namespace.
function reference(field: ReferenceField, label: string, value: unknown): Validated<string> {
  if (typeof value !== 'string') return invalid(`${label} must be a string`)
  if (isUnsafeReference(value)) return unsafe(label)
  const namespace = NAMESPACES[field]
  if (!value.startsWith(namespace) || !KEY.test(value.slice(namespace.length))) return invalid(`${label} must be ${namespace} followed by 1–128 of A–Z, a–z, 0–9, '.', '_' or '-'`)
  return { ok: true, value }
}

function nullableReference(field: ReferenceField, label: string, value: unknown): Validated<string | null> {
  if (value === null) return { ok: true, value: null }
  return reference(field, label, value)
}

// §4 — the issuer: trimmed and single-spaced, then the bounded pattern.
const ISSUER = /^[A-Za-z0-9 .,&()'/-]{2,120}$/
export function canonicalIssuer(value: string): string {
  return value.trim().replace(/ {2,}/g, ' ')
}

// A real calendar date in YYYY-MM-DD.
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/
export function isDateOnly(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const match = DATE.exec(value)
  if (!match) return false
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
  return date.toISOString().slice(0, 10) === value
}

const SHA256 = /^[0-9a-f]{64}$/

function strictKeys(body: Record<string, unknown>, keys: readonly string[], label: string): string | null {
  const unknown = Object.keys(body).filter((key) => !keys.includes(key))
  if (unknown.length > 0) return `unsupported field(s) in ${label}: ${unknown.join(', ')}`
  const missing = keys.filter((key) => !(key in body))
  if (missing.length > 0) return `missing field(s) in ${label}: ${missing.join(', ')}`
  return null
}

const REGISTRATION_KEYS = [
  'routeType',
  'environment',
  'endpointProfileReference',
  'credentialOwnerMembershipId',
  'credentialSecretReference',
  'certificateSecretReference',
  'onboardingEvidence',
  'supersedesVersionId',
] as const
const EVIDENCE_KEYS = ['reference', 'issuer', 'retrievedOn', 'checksumSha256', 'validUntil'] as const

export function isRegisteredPair(routeType: RouteType, environment: Environment): boolean {
  return ROUTE_REGISTRY[routeType].environments.includes(environment)
}

// R1 — a registration. The dates are judged against the evaluation date later (the service and the database).
export function validateRegistration(body: unknown): Validated<RegistrationRequest> {
  if (!isPlainObject(body)) return invalid('the request body must be an object')
  const keys = strictKeys(body, REGISTRATION_KEYS, 'the registration')
  if (keys) return invalid(keys)
  if (!oneOf(routeTypes, body.routeType)) return invalid('unknown route type')
  if (!oneOf(environments, body.environment)) return invalid('unknown environment')
  if (!isRegisteredPair(body.routeType, body.environment)) return { ok: false, code: 'CLAIMS_EXCHANGE_PROFILE_ROUTE_NOT_REGISTERED', message: `${body.routeType} is not registered for ${body.environment}; nothing was written` }

  const endpoint = reference('endpointProfileReference', 'endpointProfileReference', body.endpointProfileReference)
  if (!endpoint.ok) return endpoint
  const credential = nullableReference('credentialSecretReference', 'credentialSecretReference', body.credentialSecretReference)
  if (!credential.ok) return credential
  const certificate = nullableReference('certificateSecretReference', 'certificateSecretReference', body.certificateSecretReference)
  if (!certificate.ok) return certificate
  if (credential.value !== null && credential.value === certificate.value) return invalid('the credential and certificate references must differ')
  if (!isProfileUuid(body.credentialOwnerMembershipId)) return invalid('invalid credential owner membership id')
  if (body.supersedesVersionId !== null && !isProfileUuid(body.supersedesVersionId)) return invalid('invalid supersedes version id')

  const evidence = body.onboardingEvidence
  if (!isPlainObject(evidence)) return invalid('onboardingEvidence must be an object')
  const evidenceKeys = strictKeys(evidence, EVIDENCE_KEYS, 'onboardingEvidence')
  if (evidenceKeys) return invalid(evidenceKeys)
  const evidenceReference = reference('onboardingEvidenceReference', 'onboardingEvidence.reference', evidence.reference)
  if (!evidenceReference.ok) return evidenceReference
  if (typeof evidence.issuer !== 'string') return invalid('onboardingEvidence.issuer must be a string')
  if (/[\r\n]/.test(evidence.issuer)) return invalid('onboardingEvidence.issuer must be one line')
  const issuer = canonicalIssuer(evidence.issuer)
  if (!ISSUER.test(issuer)) return invalid("onboardingEvidence.issuer must be 2–120 of letters, digits, spaces and . , & ( ) ' / -")
  if (!isDateOnly(evidence.retrievedOn)) return invalid('onboardingEvidence.retrievedOn must be a YYYY-MM-DD date')
  if (evidence.checksumSha256 !== null && !(typeof evidence.checksumSha256 === 'string' && SHA256.test(evidence.checksumSha256)))
    return invalid('onboardingEvidence.checksumSha256 must be 64 lowercase hexadecimal characters or null')
  if (evidence.validUntil !== null && !isDateOnly(evidence.validUntil)) return invalid('onboardingEvidence.validUntil must be a YYYY-MM-DD date or null')
  if (evidence.validUntil !== null && evidence.validUntil < evidence.retrievedOn) return invalid('onboardingEvidence.validUntil must not precede retrievedOn')

  return {
    ok: true,
    value: {
      routeType: body.routeType,
      environment: body.environment,
      endpointProfileReference: endpoint.value,
      credentialOwnerMembershipId: body.credentialOwnerMembershipId.toLowerCase(),
      credentialSecretReference: credential.value,
      certificateSecretReference: certificate.value,
      onboardingEvidence: {
        reference: evidenceReference.value,
        issuer,
        retrievedOn: evidence.retrievedOn,
        checksumSha256: evidence.checksumSha256 as string | null,
        validUntil: evidence.validUntil as string | null,
      },
      supersedesVersionId: body.supersedesVersionId === null ? null : (body.supersedesVersionId as string).toLowerCase(),
    },
  }
}

// R2 — a review. The reason is required for a return and refused for an approval.
export function validateReview(body: unknown): Validated<ReviewRequest> {
  if (!isPlainObject(body)) return invalid('the request body must be an object')
  const keys = strictKeys(body, ['priorEventId', 'decisionCode', 'reasonCode'], 'the review')
  if (keys) return invalid(keys)
  if (!isProfileUuid(body.priorEventId)) return invalid('invalid prior event id')
  if (!oneOf(decisionCodes, body.decisionCode)) return invalid('unknown decision code')
  const decisionCode: DecisionCode = body.decisionCode
  if (decisionCode === 'RETURN_CONFIGURATION') {
    if (!oneOf(returnReasonCodes, body.reasonCode)) return invalid('a return carries one of the return reasons')
    return { ok: true, value: { priorEventId: body.priorEventId.toLowerCase(), decisionCode, reasonCode: body.reasonCode as ReturnReasonCode } }
  }
  if (body.reasonCode !== null) return invalid('an approval carries no reason')
  return { ok: true, value: { priorEventId: body.priorEventId.toLowerCase(), decisionCode, reasonCode: null } }
}

// R3 — a suspension.
export function validateSuspension(body: unknown): Validated<SuspensionRequest> {
  if (!isPlainObject(body)) return invalid('the request body must be an object')
  const keys = strictKeys(body, ['priorEventId', 'reasonCode'], 'the suspension')
  if (keys) return invalid(keys)
  if (!isProfileUuid(body.priorEventId)) return invalid('invalid prior event id')
  if (!oneOf(suspensionReasonCodes, body.reasonCode)) return invalid('a suspension carries one of the suspension reasons')
  return { ok: true, value: { priorEventId: body.priorEventId.toLowerCase(), reasonCode: body.reasonCode as SuspensionReasonCode } }
}

// R5 path values.
export const isRouteType = (value: unknown): value is RouteType => oneOf(routeTypes, value)
export const isEnvironment = (value: unknown): value is Environment => oneOf(environments, value)

// The reads take no input but the path: any query parameter or body is refused.
export function refusedReadRequest(query: unknown, body: unknown): string | null {
  const queryKeys = isPlainObject(query) ? Object.keys(query) : []
  if (queryKeys.length > 0) return `unsupported query parameter(s): ${queryKeys.join(', ')}`
  if (body !== undefined && !(isPlainObject(body) && Object.keys(body).length === 0)) return 'the read carries no body'
  return null
}
