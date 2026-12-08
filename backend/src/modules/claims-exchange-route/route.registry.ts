// A9.2 §2 (clarification 3) — the adapter registry: exactly two route-family descriptors, one per A9.1 route type. A
// descriptor is a TYPE, not a working adapter: it has routeType, adapterContractVersion and supports(), and nothing else.
// There is no dynamic module loading, no URL, no endpoint, no credential and no network.
//
// supports() is pure and total: it reads only its argument, never mutates it, never throws, has no clock or I/O, and
// returns the same answer for the same input. It returns true only when S1–S9 all hold; true means compatibility only,
// never permission to connect or transmit.

import { routeTypes } from '../claims-exchange-profile/claims-exchange-profile.types.ts'
import {
  ADAPTER_INTERFACE_CONTRACT,
  CANDIDATE_KEYS,
  ROUTE_SELECT_CONTRACT,
  type ClaimsExchangeAdapterContract,
  type RouteCandidate,
  type RouteType,
} from './route.types.ts'
import { candidateEnvironmentsOf, isCanonicalUuid, isIsoUtcInstant, isPlainObject, isSha256Hex } from './route.validation.ts'

function compatible(routeType: RouteType, candidate: unknown): boolean {
  try {
    // S1 — a plain object with exactly the RouteCandidate key set.
    if (!isPlainObject(candidate)) return false
    const keys = Object.keys(candidate)
    if (keys.length !== CANDIDATE_KEYS.length || !CANDIDATE_KEYS.every((key) => Object.prototype.hasOwnProperty.call(candidate, key))) return false
    const c = candidate as Record<string, unknown>
    // S2 — the A9.2 contract.
    if (c.contractVersion !== ROUTE_SELECT_CONTRACT) return false
    // S3 — a route candidate with no reasons.
    if (c.status !== 'ROUTE_CANDIDATE' || !Array.isArray(c.reasons) || c.reasons.length !== 0) return false
    // S4 — transport is never authorized.
    if (c.transportAuthorized !== false) return false
    // S5 — this descriptor's route.
    if (c.routeType !== routeType) return false
    // S6 — an environment that can yield a candidate on this route (never PRODUCTION).
    if (typeof c.environment !== 'string' || !(candidateEnvironmentsOf(routeType) as readonly string[]).includes(c.environment)) return false
    // S7 — canonical identifiers.
    if (![c.organizationId, c.facilityId, c.profileVersionId, c.regulatoryProfileId].every(isCanonicalUuid)) return false
    // S8 — the exact configuration fingerprint form.
    if (!isSha256Hex(c.profileFingerprintSha256)) return false
    // S9 — the snapshot instant.
    return isIsoUtcInstant(c.evaluatedAt)
  } catch {
    // A hostile argument (a throwing getter or proxy) is not compatible; supports() itself never throws.
    return false
  }
}

function descriptor(routeType: RouteType): ClaimsExchangeAdapterContract {
  return Object.freeze({
    routeType,
    adapterContractVersion: ADAPTER_INTERFACE_CONTRACT,
    supports: (candidate: RouteCandidate) => compatible(routeType, candidate),
  })
}

export const ADAPTER_DESCRIPTORS: readonly ClaimsExchangeAdapterContract[] = Object.freeze(routeTypes.map(descriptor))

export function adapterFor(routeType: RouteType): ClaimsExchangeAdapterContract {
  return ADAPTER_DESCRIPTORS.find((adapter) => adapter.routeType === routeType) as ClaimsExchangeAdapterContract
}
