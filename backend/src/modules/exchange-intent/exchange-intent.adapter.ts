// A9.3 — the thin mapping between A9.2's route candidate and the A9.3 descriptor. A9.2's answer arrives as `unknown`
// and is never cast before it is checked: a candidate under another contract, with a status outside A9.2's three, for
// another facility or organization, or without an instant is an INTEGRITY_CONFLICT (T018, T019, T035), never a
// descriptor. Nothing here selects, ranks or falls back between routes.

import { ROUTE_SELECT_CONTRACT, candidateStatuses, type CandidateStatus } from '../claims-exchange-route/route.types.ts'
import { isCanonicalUuid, isIsoUtcInstant, isPlainObject, isSha256Hex } from '../claims-exchange-route/route.validation.ts'
import {
  EXCHANGE_INTENT_CONTRACT,
  type Environment,
  type ExchangeIntentDescriptor,
  type IntentKind,
  type IntentReason,
  type IntentState,
  type RouteType,
  type SourceRef,
} from './exchange-intent.types.ts'

export type RouteFacts = {
  status: CandidateStatus
  profileVersionId: string | null
  profileFingerprintSha256: string | null
  evaluatedAt: string
}

export type RouteFactsCheck = { ok: true; value: RouteFacts } | { ok: false; code: 'INTEGRITY_CONFLICT' }

const has = <T extends string>(values: readonly T[], value: unknown): value is T => typeof value === 'string' && (values as readonly string[]).includes(value)

// The candidate must be A9.2's, for exactly the requested facility, organization, route and environment.
export function routeFactsOf(
  candidate: unknown,
  expected: { organizationId: string; facilityId: string; routeType: RouteType; environment: Environment },
): RouteFactsCheck {
  const conflict: RouteFactsCheck = { ok: false, code: 'INTEGRITY_CONFLICT' }
  if (!isPlainObject(candidate)) return conflict
  if (candidate.contractVersion !== ROUTE_SELECT_CONTRACT) return conflict
  if (!has(candidateStatuses, candidate.status)) return conflict
  if (candidate.organizationId !== expected.organizationId || candidate.facilityId !== expected.facilityId) return conflict
  if (candidate.routeType !== expected.routeType || candidate.environment !== expected.environment) return conflict
  if (candidate.transportAuthorized !== false) return conflict
  if (!isIsoUtcInstant(candidate.evaluatedAt)) return conflict
  const versionId = candidate.profileVersionId
  const fingerprint = candidate.profileFingerprintSha256
  // A version and its fingerprint travel together: both present and well-formed, or both null.
  if (versionId === null && fingerprint === null)
    return { ok: true, value: { status: candidate.status, profileVersionId: null, profileFingerprintSha256: null, evaluatedAt: candidate.evaluatedAt } }
  if (!isCanonicalUuid(versionId) || !isSha256Hex(fingerprint)) return conflict
  return { ok: true, value: { status: candidate.status, profileVersionId: versionId, profileFingerprintSha256: fingerprint, evaluatedAt: candidate.evaluatedAt } }
}

export type DescriptorParts = {
  kind: IntentKind
  state: IntentState
  reasons: readonly IntentReason[]
  organizationId: string
  facilityId: string
  encounterId: string
  route: RouteFacts
  routeType: RouteType
  environment: Environment
  sourceRef: SourceRef
}

// The descriptor in DESCRIPTOR_KEYS order. evaluatedAt is A9.2's snapshot instant: the same transaction, so the same
// transaction_timestamp(); A9.3 reads no second clock.
export function toDescriptor(parts: DescriptorParts): ExchangeIntentDescriptor {
  return {
    contractVersion: EXCHANGE_INTENT_CONTRACT,
    kind: parts.kind,
    state: parts.state,
    reasons: [...parts.reasons],
    organizationId: parts.organizationId,
    facilityId: parts.facilityId,
    encounterId: parts.encounterId,
    routeCandidateContract: ROUTE_SELECT_CONTRACT,
    routeProfileVersionId: parts.route.profileVersionId,
    routeFingerprintSha256: parts.route.profileFingerprintSha256,
    routeType: parts.routeType,
    environment: parts.environment,
    sourceRef: parts.sourceRef,
    externalRequestAuthorized: false,
    evaluatedAt: parts.route.evaluatedAt,
  }
}
