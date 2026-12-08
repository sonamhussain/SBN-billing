// A9.2 §3 — the pure selector: from validated owner facts to exactly one candidate or one refusal. No clock, no I/O, no
// database. It compares A9.1's published facts with each other (K1–K11) and maps them; it never recomputes evidence
// expiry, custody, regulatory currentness or the scope history, and imports none of A9.1's reducer, usability evaluator,
// regulatory selector or repository. Owner facts arrive as `unknown` and are never cast before they are checked.

import {
  PROFILE_CONTRACT_VERSION,
  TERMINAL_STATES,
  blockingReasons as BLOCKING_ORDER,
  usabilityValues,
  versionStates,
  type BlockingReason,
  type VersionState,
} from '../claims-exchange-profile/claims-exchange-profile.types.ts'
import {
  REASON_OF_BLOCKING,
  ROUTE_SELECT_CONTRACT,
  reasons as REASON_ORDER,
  type ConsistencyCheck,
  type Reason,
  type RouteCandidate,
  type RouteRequestFacility,
} from './route.types.ts'
import { isCanonicalUuid, isDateOnly, isEnvironment, isIsoUtcInstant, isPlainObject, isRouteType, isSha256Hex, type RouteRequest } from './route.validation.ts'

export type SelectorInput = {
  // The validated request (§3 step 1) and the A2 facility identity read in the same snapshot (§4).
  request: RouteRequest & { facilityId: string }
  facility: RouteRequestFacility
  // A9.1's ClaimsExchangeScopeView and, when the scope has a latest version, its ClaimsExchangeProfileVersionView.
  scope: unknown
  version: unknown
  // transaction_timestamp() of the read snapshot.
  evaluatedAt: unknown
}

export type SelectorResult = { ok: true; value: RouteCandidate } | { ok: false; code: 'INTEGRITY_CONFLICT'; check: ConsistencyCheck }

const conflict = (check: ConsistencyCheck): SelectorResult => ({ ok: false, code: 'INTEGRITY_CONFLICT', check })
const has = <T extends string>(values: readonly T[], value: unknown): value is T => typeof value === 'string' && (values as readonly string[]).includes(value)
const SCOPE_STATES = ['NO_CONFIGURATION', ...versionStates] as const

type LatestFacts = { versionId: string; fingerprint: string; state: VersionState; usable: boolean; blocking: BlockingReason[] }
type ChainFacts = { versionId: string; sequenceOfRegister: number; state: VersionState }[]
type ScopeFacts = { facilityId: string; routeType: string; environment: string; scopeState: string; latest: LatestFacts | null; chain: ChainFacts; evaluatedOn: string }
type VersionFacts = {
  versionId: string
  facilityId: string
  routeType: string
  environment: string
  fingerprint: string
  regulatoryProfileId: string
  supersedesVersionId: string | null
  state: VersionState
  usable: boolean
  blocking: BlockingReason[]
  evaluatedOn: string
}

const CONSTANTS_HOLD = (view: Record<string, unknown>) =>
  view.transmissionAuthority === 'NOT_GRANTED' && view.credentialValidity === 'NOT_ESTABLISHED' && view.externalOnboarding === 'NOT_ESTABLISHED'

function blockingOf(value: unknown): BlockingReason[] | null {
  if (!Array.isArray(value) || !value.every((reason) => has(BLOCKING_ORDER, reason))) return null
  return [...value] as BlockingReason[]
}

// K2 — every field the selector reads, in its known type and vocabulary. Anything unknown or malformed is null.
function readScope(view: Record<string, unknown>): ScopeFacts | null {
  const { facilityId, routeType, environment, scopeState, latestVersion, chain, evaluatedOn } = view
  if (!isCanonicalUuid(facilityId) || !isRouteType(routeType) || !isEnvironment(environment) || !has(SCOPE_STATES, scopeState) || !isDateOnly(evaluatedOn)) return null
  if (!Array.isArray(chain)) return null
  const entries: ChainFacts = []
  for (const entry of chain) {
    if (!isPlainObject(entry) || !isCanonicalUuid(entry.versionId) || !has(versionStates, entry.state)) return null
    if (typeof entry.sequenceOfRegister !== 'number' || !Number.isSafeInteger(entry.sequenceOfRegister) || entry.sequenceOfRegister < 1) return null
    entries.push({ versionId: entry.versionId, sequenceOfRegister: entry.sequenceOfRegister, state: entry.state })
  }
  let latest: LatestFacts | null = null
  if (latestVersion !== null) {
    if (!isPlainObject(latestVersion)) return null
    const blocking = blockingOf(latestVersion.blockingReasons)
    if (!isCanonicalUuid(latestVersion.versionId) || !isSha256Hex(latestVersion.configurationFingerprintSha256) || !has(versionStates, latestVersion.state)) return null
    if (!has(usabilityValues, latestVersion.currentUsability) || blocking === null) return null
    latest = {
      versionId: latestVersion.versionId,
      fingerprint: latestVersion.configurationFingerprintSha256,
      state: latestVersion.state,
      usable: latestVersion.currentUsability === 'USABLE_FOR_LATER_CONFORMANCE',
      blocking,
    }
  }
  return { facilityId, routeType, environment, scopeState, latest, chain: entries, evaluatedOn }
}

function readVersion(view: Record<string, unknown>): VersionFacts | null {
  const { versionId, facilityId, routeType, environment, configurationFingerprintSha256, facilityRegulatoryProfile, supersedesVersionId, state, currentUsability, evaluatedOn } = view
  const blocking = blockingOf(view.blockingReasons)
  if (!isCanonicalUuid(versionId) || !isCanonicalUuid(facilityId) || !isRouteType(routeType) || !isEnvironment(environment)) return null
  if (!isSha256Hex(configurationFingerprintSha256) || !isPlainObject(facilityRegulatoryProfile) || !isCanonicalUuid(facilityRegulatoryProfile.id)) return null
  if (supersedesVersionId !== null && !isCanonicalUuid(supersedesVersionId)) return null
  if (!has(versionStates, state) || !has(usabilityValues, currentUsability) || blocking === null || !isDateOnly(evaluatedOn)) return null
  return {
    versionId,
    facilityId,
    routeType,
    environment,
    fingerprint: configurationFingerprintSha256,
    regulatoryProfileId: facilityRegulatoryProfile.id,
    supersedesVersionId,
    state,
    usable: currentUsability === 'USABLE_FOR_LATER_CONFORMANCE',
    blocking,
    evaluatedOn,
  }
}

const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((value, index) => value === b[index])

// K9 — the structural agreement of a version's state, its environment and its published disposition. It reads only the
// published facts; it does not decide expiry, custody or regulatory currentness.
function dispositionConsistent(state: VersionState, environment: string, usable: boolean, blocking: BlockingReason[]): boolean {
  const indexes = blocking.map((reason) => BLOCKING_ORDER.indexOf(reason))
  if (!indexes.every((index, position) => position === 0 || index > indexes[position - 1])) return false
  if (usable !== (blocking.length === 0)) return false
  if (usable && state !== 'CONFIGURATION_REVIEWED') return false
  if ((state === 'CONFIGURATION_PENDING') !== blocking.includes('NOT_REVIEWED')) return false
  if ((state === 'CONFIGURATION_RETURNED') !== blocking.includes('RETURNED')) return false
  if ((state === 'CONFIGURATION_SUSPENDED') !== blocking.includes('SUSPENDED')) return false
  if ((environment === 'PRODUCTION') !== blocking.includes('PRODUCTION_NOT_ENABLED')) return false
  return true
}

const ordered = (values: Reason[]) => [...new Set(values)].sort((a, b) => REASON_ORDER.indexOf(a) - REASON_ORDER.indexOf(b))

export function selectCandidate(input: SelectorInput): SelectorResult {
  const { request, facility, scope, version, evaluatedAt } = input

  // K1 — both owner views carry A9.1's contract.
  if (!isPlainObject(scope) || scope.contractVersion !== PROFILE_CONTRACT_VERSION) return conflict('K1')
  if (version !== null && (!isPlainObject(version) || version.contractVersion !== PROFILE_CONTRACT_VERSION)) return conflict('K1')

  // K2 — every enumerated and identifying value is known and well formed (and so is the snapshot instant).
  const s = readScope(scope)
  if (s === null || !isIsoUtcInstant(evaluatedAt)) return conflict('K2')
  const v = version === null ? null : readVersion(version as Record<string, unknown>)
  if (version !== null && v === null) return conflict('K2')

  // K3 — the three fixed A9.1 constants, in both views.
  if (!CONSTANTS_HOLD(scope) || (version !== null && !CONSTANTS_HOLD(version as Record<string, unknown>))) return conflict('K3')

  // K4 — NO_CONFIGURATION if and only if there is no latest version and the chain is empty.
  const none = s.scopeState === 'NO_CONFIGURATION'
  if (none !== (s.latest === null) || none !== (s.chain.length === 0)) return conflict('K4')

  // K5 — the scope agrees with its latest version, and the chain is in its authoritative order (never re-sorted).
  if (s.latest !== null) {
    const tail = s.chain[s.chain.length - 1]
    if (s.scopeState !== s.latest.state || tail.versionId !== s.latest.versionId || tail.state !== s.latest.state) return conflict('K5')
    const ids = new Set<string>()
    for (let index = 0; index < s.chain.length; index += 1) {
      const entry = s.chain[index]
      if (ids.has(entry.versionId)) return conflict('K5')
      ids.add(entry.versionId)
      if (index > 0 && entry.sequenceOfRegister <= s.chain[index - 1].sequenceOfRegister) return conflict('K5')
      if (index < s.chain.length - 1 && !TERMINAL_STATES.includes(entry.state)) return conflict('K5')
    }
    const previous = s.chain.length > 1 ? s.chain[s.chain.length - 2].versionId : null
    if (v === null || v.supersedesVersionId !== previous) return conflict('K5')
  }

  // K6 — the scope view answers exactly the validated request.
  if (s.facilityId !== request.facilityId || s.routeType !== request.routeType || s.environment !== request.environment) return conflict('K6')

  // K7 / K8 — the version view is the scope's latest version, with the same identity and disposition; one evaluation day.
  if (s.latest !== null && v !== null) {
    const l = s.latest
    if (v.versionId !== l.versionId || v.fingerprint !== l.fingerprint || v.facilityId !== request.facilityId || v.routeType !== request.routeType || v.environment !== request.environment || v.state !== l.state)
      return conflict('K7')
    if (v.usable !== l.usable || !sameList(v.blocking, l.blocking) || v.evaluatedOn !== s.evaluatedOn) return conflict('K8')
  } else if (v !== null) {
    return conflict('K7')
  }
  if ((evaluatedAt as string).slice(0, 10) !== s.evaluatedOn) return conflict('K8')

  // K9 — state, environment and disposition agree structurally.
  if (s.latest !== null && !dispositionConsistent(s.latest.state, s.environment, s.latest.usable, s.latest.blocking)) return conflict('K9')

  // K10 — the A2 facility is the facility both A9.1 views describe.
  if (facility.id !== request.facilityId || !isCanonicalUuid(facility.organizationId)) return conflict('K10')

  // K11 — more than one current A2 profile fits the route: an integrity refusal, never a guess.
  if (s.latest !== null && s.latest.blocking.includes('REGULATORY_PROFILE_AMBIGUOUS')) return conflict('K11')

  // Step 5 — the candidate.
  const base = {
    contractVersion: ROUTE_SELECT_CONTRACT,
    organizationId: facility.organizationId,
    facilityId: request.facilityId,
    routeType: request.routeType,
    environment: request.environment,
  }
  if (s.latest === null || v === null) {
    return {
      ok: true,
      value: {
        ...base,
        profileVersionId: null,
        profileFingerprintSha256: null,
        regulatoryProfileId: null,
        status: 'NOT_SELECTABLE',
        reasons: ['PROFILE_ABSENT'],
        transportAuthorized: false,
        evaluatedAt: evaluatedAt as string,
      },
    }
  }
  const identity = { profileVersionId: v.versionId, profileFingerprintSha256: v.fingerprint, regulatoryProfileId: v.regulatoryProfileId }
  const tail = { transportAuthorized: false as const, evaluatedAt: evaluatedAt as string }
  if (s.latest.usable) return { ok: true, value: { ...base, ...identity, status: 'ROUTE_CANDIDATE', reasons: [], ...tail } }
  if (request.environment === 'PRODUCTION' && sameList(s.latest.blocking, ['PRODUCTION_NOT_ENABLED']))
    return { ok: true, value: { ...base, ...identity, status: 'CONFIGURATION_ONLY', reasons: ['TRANSPORT_GATE_NOT_ESTABLISHED'], ...tail } }
  const mapped = ordered(s.latest.blocking.map((reason) => REASON_OF_BLOCKING[reason as Exclude<BlockingReason, 'REGULATORY_PROFILE_AMBIGUOUS'>]))
  return { ok: true, value: { ...base, ...identity, status: 'NOT_SELECTABLE', reasons: mapped, ...tail } }
}
